-- Migration 021: multiplayer uses the Practice scoring (WPM / accuracy as computed by the Practice engine)
--
-- WHY: Practice now scores like Monkeytype (WPM from fully correct words, keystroke based accuracy, rounded duration,
-- see src/components/typing/practice/mtStats.ts). 1v1, 2v2 and 1v2 must use the same numbers, and the database must
-- not keep accepting numbers from another formula.
--
-- WHAT CHANGES
--  * submit_match_results and team_submit_result take one more argument, p_stats (JSONB): the raw tallies the headline numbers
--    were computed from (duration_ms, correct_word, all_correct, incorrect, extra, missed, keys_correct, keys_incorrect, plus
--    informational raw_wpm / consistency / key_consistency).
--  * The server RE-COMPUTES WPM and accuracy from those tallies with the Practice formulas
--        wpm      = ROUND( correct_word / 5 / (duration_ms / 60000), 2 )
--        accuracy = ROUND( keys_correct * 100 / (keys_correct + keys_incorrect), 2 )
--    refuses a result whose headline numbers do not follow from its tallies (tolerance 0.011), stores the SERVER-computed values
--    and the sanitised tallies (new nullable column final_stats), and applies plausibility limits (duration vs the real match
--    clock, keystroke rate, tally consistency, WPM cap).
--  * The old signatures are dropped, so the old "trust whatever wpm the client sends" entry points no longer exist.
--
-- DOES NOT CHANGE: the winner rule (individual score = final_wpm * final_accuracy / 100, rounded to 2 decimals; higher wins;
-- ties unchanged), team average scoring, forfeits, points / rewards (+20 forfeit rule, no points for team modes), idempotent
-- result storage (written once, never overwritten), overdue zero-scoring, RLS, Realtime, rematches, avatars. final_wpm /
-- final_accuracy are NUMERIC already, so 2-decimal values need no schema change.
--
-- KNOWN LIMIT: the tallies are still reported by the client. Without the full keystroke log on the server a modified client can
-- report invented tallies that are internally consistent and physically plausible (same trust level as before, now with
-- exact formulas and tighter checks). Closing this needs the event log to be uploaded and replayed in SQL (larger change).
--
-- Manual step: run this file in the Supabase SQL Editor BEFORE using the updated client (the client calls the new signatures).
-- Idempotent.

-------------------------------------------------------------------------------
-- 0. Extra limits (kept apart from _mt_cfg from migration 018, which stays untouched)
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._mt_score_cfg(p_key TEXT)
RETURNS NUMERIC
LANGUAGE sql IMMUTABLE
SET search_path = ''
AS $$
    SELECT CASE p_key
        WHEN 'max_keys_per_second'  THEN 30     -- sustained human peak is about 15-20
        WHEN 'duration_slack_ms'    THEN 1000   -- claimed duration may exceed the real elapsed time by this much (clock error)
        WHEN 'round_early_ms'       THEN 500    -- a timed round may be claimed at most this much shorter than its length
        WHEN 'round_stall_ms'       THEN 15000  -- ... and at most this much longer (frozen tab, slow timer)
        WHEN 'tally_tolerance'      THEN 0.011  -- allowed difference between claimed and recomputed wpm / accuracy
    END;
$$;

-------------------------------------------------------------------------------
-- 1. Where the validated tallies are kept (nullable, additive)
-------------------------------------------------------------------------------
ALTER TABLE public.match_players      ADD COLUMN IF NOT EXISTS final_stats JSONB;
ALTER TABLE public.team_match_players ADD COLUMN IF NOT EXISTS final_stats JSONB;

-------------------------------------------------------------------------------
-- 2. Verification (internal)
-------------------------------------------------------------------------------
-- Returns {wpm, accuracy, stats} computed by the server. Raises on any inconsistency.
CREATE OR REPLACE FUNCTION public._mt_verify_stats(
    p_wpm NUMERIC, p_accuracy NUMERIC, p_progress NUMERIC, p_stats JSONB,
    p_started_at TIMESTAMPTZ, p_duration_seconds INT
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    k TEXT;
    v_dur NUMERIC; v_cw NUMERIC; v_ac NUMERIC; v_inc NUMERIC; v_ext NUMERIC; v_mis NUMERIC; v_kc NUMERIC; v_ki NUMERIC;
    v_elapsed NUMERIC;
    v_wpm NUMERIC; v_acc NUMERIC;
    v_raw NUMERIC; v_cons NUMERIC; v_kcons NUMERIC;
BEGIN
    IF p_stats IS NULL OR jsonb_typeof(p_stats) <> 'object' THEN
        RAISE EXCEPTION 'Result statistics are required.';
    END IF;

    FOREACH k IN ARRAY ARRAY['duration_ms','correct_word','all_correct','incorrect','extra','missed','keys_correct','keys_incorrect'] LOOP
        IF NOT (p_stats ? k) OR jsonb_typeof(p_stats -> k) <> 'number' THEN
            RAISE EXCEPTION 'Result statistics are incomplete (%).', k;
        END IF;
        IF (p_stats ->> k)::NUMERIC < 0 OR (p_stats ->> k)::NUMERIC <> TRUNC((p_stats ->> k)::NUMERIC)
           OR (p_stats ->> k)::NUMERIC > 1000000 THEN
            RAISE EXCEPTION 'Result statistics are invalid (%).', k;
        END IF;
    END LOOP;

    v_dur := (p_stats ->> 'duration_ms')::NUMERIC;
    v_cw  := (p_stats ->> 'correct_word')::NUMERIC;
    v_ac  := (p_stats ->> 'all_correct')::NUMERIC;
    v_inc := (p_stats ->> 'incorrect')::NUMERIC;
    v_ext := (p_stats ->> 'extra')::NUMERIC;
    v_mis := (p_stats ->> 'missed')::NUMERIC;
    v_kc  := (p_stats ->> 'keys_correct')::NUMERIC;
    v_ki  := (p_stats ->> 'keys_incorrect')::NUMERIC;

    IF v_dur < 1000 THEN
        RAISE EXCEPTION 'Implausible result: duration too short.';
    END IF;

    -- Duration against the real match clock
    v_elapsed := EXTRACT(EPOCH FROM (now() - p_started_at));
    IF v_dur > v_elapsed * 1000 + public._mt_score_cfg('duration_slack_ms') THEN
        RAISE EXCEPTION 'Implausible result: duration longer than the match.';
    END IF;
    IF p_progress < 100 THEN
        -- timer based result: the round length, give or take clock error / a stalled timer
        IF v_dur < p_duration_seconds * 1000 - public._mt_score_cfg('round_early_ms')
           OR v_dur > p_duration_seconds * 1000 + public._mt_score_cfg('round_stall_ms') THEN
            RAISE EXCEPTION 'Implausible result: duration does not match the round length.';
        END IF;
    END IF;

    -- The tallies must describe a typeable result
    IF v_cw > v_ac OR (v_ac + v_inc + v_ext) > (v_kc + v_ki) THEN
        RAISE EXCEPTION 'Implausible result: inconsistent character statistics.';
    END IF;
    IF (v_kc + v_ki) > (v_dur / 1000.0) * public._mt_score_cfg('max_keys_per_second') THEN
        RAISE EXCEPTION 'Implausible result: keystroke rate too high.';
    END IF;

    -- Practice formulas, applied by the server
    v_wpm := ROUND(v_cw / 5.0 / (v_dur / 60000.0), 2);
    v_acc := CASE WHEN (v_kc + v_ki) = 0 THEN 0 ELSE ROUND(v_kc * 100.0 / (v_kc + v_ki), 2) END;

    IF v_wpm > public._mt_cfg('max_wpm') THEN
        RAISE EXCEPTION 'Implausible result: WPM exceeds the allowed maximum.';
    END IF;
    IF ABS(p_wpm - v_wpm) > public._mt_score_cfg('tally_tolerance')
       OR ABS(p_accuracy - v_acc) > public._mt_score_cfg('tally_tolerance') THEN
        RAISE EXCEPTION 'Result does not match its statistics.';
    END IF;

    -- Informational numbers (raw WPM, consistency) are kept only when they are plausible numbers
    v_raw   := CASE WHEN jsonb_typeof(p_stats -> 'raw_wpm') = 'number' AND (p_stats ->> 'raw_wpm')::NUMERIC BETWEEN 0 AND 2000
                    THEN ROUND((p_stats ->> 'raw_wpm')::NUMERIC, 2) END;
    v_cons  := CASE WHEN jsonb_typeof(p_stats -> 'consistency') = 'number' AND (p_stats ->> 'consistency')::NUMERIC BETWEEN 0 AND 100
                    THEN ROUND((p_stats ->> 'consistency')::NUMERIC, 2) END;
    v_kcons := CASE WHEN jsonb_typeof(p_stats -> 'key_consistency') = 'number' AND (p_stats ->> 'key_consistency')::NUMERIC BETWEEN 0 AND 100
                    THEN ROUND((p_stats ->> 'key_consistency')::NUMERIC, 2) END;

    RETURN jsonb_build_object(
        'wpm', v_wpm,
        'accuracy', v_acc,
        'stats', jsonb_build_object(
            'duration_ms', v_dur, 'correct_word', v_cw, 'all_correct', v_ac, 'incorrect', v_inc, 'extra', v_ext,
            'missed', v_mis, 'keys_correct', v_kc, 'keys_incorrect', v_ki,
            'raw_wpm', v_raw, 'consistency', v_cons, 'key_consistency', v_kcons
        )
    );
END;
$$;

-------------------------------------------------------------------------------
-- 3. 1v1: submit_match_results (migration 018 logic + verified statistics)
-------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.submit_match_results(UUID, NUMERIC, NUMERIC, NUMERIC);

CREATE OR REPLACE FUNCTION public.submit_match_results(
    p_match_id UUID,
    p_final_wpm NUMERIC,
    p_final_accuracy NUMERIC,
    p_final_progress NUMERIC,
    p_stats JSONB
) RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID;
    v_player_id UUID;
    v_match RECORD;
    v_has_finished BOOLEAN;
    v_status TEXT;
    v_winner UUID;
    v_elapsed NUMERIC;
    v_verified JSONB;
BEGIN
    v_uid := auth.uid();
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;

    IF p_final_wpm IS NULL OR p_final_accuracy IS NULL OR p_final_progress IS NULL THEN
        RAISE EXCEPTION 'Metrics cannot be null.';
    END IF;

    IF p_final_wpm < 0 OR p_final_accuracy < 0 OR p_final_accuracy > 100
       OR p_final_progress < 0 OR p_final_progress > 100 THEN
        RAISE EXCEPTION 'Invalid metric bounds.';
    END IF;

    IF p_final_wpm > public._mt_cfg('max_wpm') THEN
        RAISE EXCEPTION 'Implausible result: WPM exceeds the allowed maximum.';
    END IF;

    -- Lock match row (serialises all submissions / finalization for this match)
    SELECT * INTO v_match FROM public.matches WHERE id = p_match_id FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Match not found.';
    END IF;

    IF v_match.status NOT IN ('active', 'countdown', 'completed') THEN
        RAISE EXCEPTION 'Match is not active or completed. Current status: %', v_match.status;
    END IF;

    -- Already completed: return the authoritative persisted state.
    IF v_match.status = 'completed' THEN
        RETURN json_build_object('status', 'completed', 'winner_id', v_match.winner_player_id);
    END IF;

    IF v_match.started_at IS NULL OR now() < v_match.started_at THEN
        RAISE EXCEPTION 'Match has not started yet.';
    END IF;

    -- Too late: everybody without a result is scored 0 and the match is closed (no stalling).
    IF public._mt_resolve_overdue(p_match_id) THEN
        SELECT status, winner_player_id INTO v_status, v_winner FROM public.matches WHERE id = p_match_id;
        RETURN json_build_object('status', v_status, 'winner_id', v_winner);
    END IF;

    v_elapsed := EXTRACT(EPOCH FROM (now() - v_match.started_at));

    -- Timing: a timer-based result only after started_at + duration; a completed passage may be
    -- submitted early, but not faster than the shortest passage can physically be typed.
    IF p_final_progress < 100
       AND now() < v_match.started_at + (v_match.duration_seconds * interval '1 second') THEN
        RAISE EXCEPTION 'Premature result submission. Timer has not expired and passage is not complete.';
    END IF;
    IF p_final_progress >= 100 AND v_elapsed < public._mt_cfg('min_full_passage_seconds') THEN
        RAISE EXCEPTION 'Implausible result: passage completed faster than possible.';
    END IF;

    SELECT id, (finished_at IS NOT NULL) INTO v_player_id, v_has_finished
    FROM public.match_players
    WHERE match_id = p_match_id
      AND (
          (user_id = v_uid AND guest_id IS NULL) OR
          (guest_id = v_uid AND user_id IS NULL)
      )
      AND left_at IS NULL
    FOR UPDATE;

    IF v_player_id IS NULL THEN
        RAISE EXCEPTION 'Not an active participant.';
    END IF;

    -- Idempotent: metrics are written once and never overwritten (a repeated submission is not even re-verified).
    IF NOT v_has_finished THEN
        v_verified := public._mt_verify_stats(p_final_wpm, p_final_accuracy, p_final_progress, p_stats,
                                              v_match.started_at, v_match.duration_seconds);
        UPDATE public.match_players
        SET final_wpm = (v_verified ->> 'wpm')::NUMERIC,
            final_accuracy = (v_verified ->> 'accuracy')::NUMERIC,
            final_progress = p_final_progress,
            final_stats = v_verified -> 'stats',
            finished_at = now()
        WHERE id = v_player_id
          AND finished_at IS NULL
          AND forfeited_at IS NULL;
    END IF;

    PERFORM public.finalize_match_if_ready(p_match_id);

    SELECT status, winner_player_id INTO v_status, v_winner
    FROM public.matches WHERE id = p_match_id;

    RETURN json_build_object('status', v_status, 'winner_id', v_winner);
END;
$$;

-------------------------------------------------------------------------------
-- 4. Teams: team_submit_result (migration 018 logic + verified statistics)
-------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.team_submit_result(UUID, NUMERIC, NUMERIC, NUMERIC);

CREATE OR REPLACE FUNCTION public.team_submit_result(
    p_match_id UUID, p_wpm NUMERIC, p_accuracy NUMERIC, p_progress NUMERIC, p_stats JSONB
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_m public.team_matches%ROWTYPE;
    v_p public.team_match_players%ROWTYPE;
    v_elapsed NUMERIC;
    v_verified JSONB;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
    IF p_wpm IS NULL OR p_wpm < 0 OR p_wpm > public._mt_cfg('max_wpm')
       OR p_accuracy IS NULL OR p_accuracy < 0 OR p_accuracy > 100
       OR p_progress IS NULL OR p_progress < 0 OR p_progress > 100 THEN
        RAISE EXCEPTION 'Invalid result values.';
    END IF;

    SELECT * INTO v_m FROM public.team_matches WHERE id = p_match_id FOR UPDATE;
    IF v_m.id IS NULL THEN RAISE EXCEPTION 'Match not found.'; END IF;

    SELECT * INTO v_p FROM public.team_match_players
     WHERE match_id = p_match_id AND uid = v_uid AND left_at IS NULL;
    IF v_p.id IS NULL THEN RAISE EXCEPTION 'You are not an active participant in this match.'; END IF;

    PERFORM public._team_maintain(p_match_id);
    SELECT * INTO v_m FROM public.team_matches WHERE id = p_match_id;

    IF v_m.status = 'completed' OR v_p.finished_at IS NOT NULL THEN
        RETURN public._team_state_json(p_match_id, v_uid); -- idempotent: cannot change the outcome
    END IF;
    IF v_m.status <> 'active' OR v_m.started_at IS NULL THEN
        RETURN json_build_object('ok', false, 'reason', 'not_active');
    END IF;

    v_elapsed := EXTRACT(EPOCH FROM (now() - v_m.started_at));
    IF v_elapsed < v_m.duration_seconds
       AND NOT (p_progress >= 100 AND v_elapsed >= public._mt_cfg('min_full_passage_seconds')) THEN
        RETURN json_build_object('ok', false, 'reason', 'too_early'); -- clock skew; client retries
    END IF;

    v_verified := public._mt_verify_stats(p_wpm, p_accuracy, p_progress, p_stats, v_m.started_at, v_m.duration_seconds);

    UPDATE public.team_match_players
       SET final_wpm = (v_verified ->> 'wpm')::NUMERIC,
           final_accuracy = (v_verified ->> 'accuracy')::NUMERIC,
           final_progress = p_progress,
           final_stats = v_verified -> 'stats',
           finished_at = now()
     WHERE id = v_p.id AND finished_at IS NULL;

    IF NOT EXISTS (
        SELECT 1 FROM public.team_match_players
         WHERE match_id = p_match_id AND left_at IS NULL AND forfeited_at IS NULL AND finished_at IS NULL
    ) THEN
        PERFORM public._team_finalize(p_match_id, NULL, 'completed');
    END IF;

    RETURN public._team_state_json(p_match_id, v_uid);
END;
$$;

-------------------------------------------------------------------------------
-- 5. Grants (migration 018: functions are private unless granted)
-------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public._mt_score_cfg(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._mt_verify_stats(NUMERIC, NUMERIC, NUMERIC, JSONB, TIMESTAMPTZ, INT) FROM PUBLIC, anon, authenticated;

REVOKE ALL ON FUNCTION public.submit_match_results(UUID, NUMERIC, NUMERIC, NUMERIC, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_match_results(UUID, NUMERIC, NUMERIC, NUMERIC, JSONB) TO authenticated;

REVOKE ALL ON FUNCTION public.team_submit_result(UUID, NUMERIC, NUMERIC, NUMERIC, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.team_submit_result(UUID, NUMERIC, NUMERIC, NUMERIC, JSONB) TO authenticated;

NOTIFY pgrst, 'reload schema';
