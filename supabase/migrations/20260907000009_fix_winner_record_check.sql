-- Migration 009: Fix NULL winner (persistent DRAW) and the result-submission timing guard
--
-- ROOT CAUSE (winner):
--   Migrations 004, 005, 007 and 008 guarded winner determination with
--       IF v_p1 IS NOT NULL AND v_p2 IS NOT NULL THEN ...
--   where v_p1 / v_p2 are RECORDs loaded by
--       SELECT * FROM public.match_players WHERE ... AND left_at IS NULL
--   In PostgreSQL, `record IS NOT NULL` is TRUE only when EVERY column of the
--   record is non-null. Here left_at is always NULL (it is the filter), and one
--   of user_id / guest_id is always NULL by the table's CHECK constraint. So the
--   test was always FALSE, no branch ran, v_winner_id stayed NULL, and the match
--   was still written as 'completed' with winner_player_id = NULL (shown as DRAW).
--   The "opponent left" branches were unreachable for the same reason.
--   Fix: test the non-null primary key (v_pN.id IS NOT NULL).
--
-- ROOT CAUSE (timing):
--   Migration 008 used  now() < started_at + (duration_seconds + 10) seconds
--   which REJECTS honest submissions for 10 extra seconds after the timer ends.
--   Fix: reject only before started_at + duration_seconds.
--
-- Scope: finalize_match_if_ready and submit_match_results only. No RLS, grant or
-- unrelated function changes. Signatures are unchanged, so CREATE OR REPLACE
-- preserves existing ACLs; client-facing grants are restated explicitly.

-------------------------------------------------------------------------------
-- 1. finalize_match_if_ready  (single winner-determination path)
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.finalize_match_if_ready(p_match_id UUID)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_match_status TEXT;
    v_finished_count INT;
    v_player_count INT;
    v_p1 RECORD;
    v_p2 RECORD;
    v_winner_id UUID;
    v_p1_score NUMERIC;
    v_p2_score NUMERIC;
BEGIN
    -- Callers (submit_match_results / cleanup_stale_players) hold the matches row lock.
    SELECT status INTO v_match_status FROM public.matches WHERE id = p_match_id;

    -- 'countdown' is accepted because the client-driven set_match_active RPC may
    -- not have landed yet; submit_match_results enforces started_at itself.
    IF v_match_status IS NULL OR v_match_status NOT IN ('active', 'countdown') THEN
        RETURN;
    END IF;

    SELECT count(*), count(finished_at) INTO v_player_count, v_finished_count
    FROM public.match_players
    WHERE match_id = p_match_id AND left_at IS NULL;

    -- Both participants gone: preserve existing explicit no-winner behaviour.
    IF v_player_count = 0 THEN
        UPDATE public.matches
        SET status = 'cancelled', winner_player_id = NULL, ended_at = now()
        WHERE id = p_match_id;
        RETURN;
    END IF;

    -- Not everyone still present has submitted yet.
    IF v_finished_count < v_player_count THEN
        RETURN;
    END IF;

    SELECT * INTO v_p1 FROM public.match_players
    WHERE match_id = p_match_id AND player_slot = 1 AND left_at IS NULL;

    SELECT * INTO v_p2 FROM public.match_players
    WHERE match_id = p_match_id AND player_slot = 2 AND left_at IS NULL;

    IF v_p1.id IS NOT NULL AND v_p2.id IS NOT NULL THEN
        -- Normal two-player result: both must carry valid metrics. A missing
        -- metric must never silently become a draw, so leave the match open.
        IF v_p1.final_wpm IS NULL OR v_p1.final_accuracy IS NULL
           OR v_p2.final_wpm IS NULL OR v_p2.final_accuracy IS NULL THEN
            RAISE WARNING 'finalize_match_if_ready: match % has finished players with missing metrics; not finalizing.', p_match_id;
            RETURN;
        END IF;

        -- Final Score = WPM * (Accuracy / 100), NUMERIC, rounded to 2 decimals.
        v_p1_score := ROUND((v_p1.final_wpm * (v_p1.final_accuracy / 100.0))::NUMERIC, 2);
        v_p2_score := ROUND((v_p2.final_wpm * (v_p2.final_accuracy / 100.0))::NUMERIC, 2);

        IF v_p1_score > v_p2_score THEN
            v_winner_id := v_p1.id;
        ELSIF v_p2_score > v_p1_score THEN
            v_winner_id := v_p2.id;
        ELSE
            v_winner_id := NULL; -- genuine draw: equal rounded Final Scores
        END IF;

    ELSIF v_p1.id IS NOT NULL THEN
        -- Opponent securely left; remaining player must have a valid submitted result.
        IF v_p1.final_wpm IS NULL OR v_p1.final_accuracy IS NULL THEN
            RETURN;
        END IF;
        v_winner_id := v_p1.id;

    ELSIF v_p2.id IS NOT NULL THEN
        IF v_p2.final_wpm IS NULL OR v_p2.final_accuracy IS NULL THEN
            RETURN;
        END IF;
        v_winner_id := v_p2.id;

    ELSE
        -- Active rows exist but occupy neither slot 1 nor 2: inconsistent, do not guess.
        RAISE WARNING 'finalize_match_if_ready: match % has no active player in slot 1 or 2; not finalizing.', p_match_id;
        RETURN;
    END IF;

    UPDATE public.matches
    SET status = 'completed',
        winner_player_id = v_winner_id,
        ended_at = now()
    WHERE id = p_match_id
      AND status IN ('active', 'countdown');
END;
$$;
-- Internal function: same revocation as previous migrations (hardening handled separately).
REVOKE ALL ON FUNCTION public.finalize_match_if_ready(UUID) FROM public;


-------------------------------------------------------------------------------
-- 2. submit_match_results  (timing guard corrected, otherwise unchanged)
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.submit_match_results(
    p_match_id UUID,
    p_final_wpm NUMERIC,
    p_final_accuracy NUMERIC,
    p_final_progress NUMERIC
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

    -- Nobody can have a result before the match has started.
    IF v_match.started_at IS NULL OR now() < v_match.started_at THEN
        RAISE EXCEPTION 'Match has not started yet.';
    END IF;

    -- Timing: a timer-based result is accepted only once started_at + duration has
    -- passed. A player who completed the whole passage (progress = 100) may submit
    -- early. No grace is added to, or removed from, the full match duration.
    IF p_final_progress < 100
       AND now() < v_match.started_at + (v_match.duration_seconds * interval '1 second') THEN
        RAISE EXCEPTION 'Premature result submission. Timer has not expired and passage is not complete.';
    END IF;

    -- Caller's active participant row (guest / authenticated identity rule unchanged)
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

    -- Idempotent: metrics are written once and never overwritten.
    IF NOT v_has_finished THEN
        UPDATE public.match_players
        SET final_wpm = p_final_wpm,
            final_accuracy = p_final_accuracy,
            final_progress = p_final_progress,
            finished_at = now()
        WHERE id = v_player_id
          AND finished_at IS NULL;
    END IF;

    -- Centralised finalization
    PERFORM public.finalize_match_if_ready(p_match_id);

    SELECT status, winner_player_id INTO v_status, v_winner
    FROM public.matches WHERE id = p_match_id;

    RETURN json_build_object('status', v_status, 'winner_id', v_winner);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.submit_match_results(UUID, NUMERIC, NUMERIC, NUMERIC) FROM public;
REVOKE EXECUTE ON FUNCTION public.submit_match_results(UUID, NUMERIC, NUMERIC, NUMERIC) FROM anon;
GRANT EXECUTE ON FUNCTION public.submit_match_results(UUID, NUMERIC, NUMERIC, NUMERIC) TO authenticated;
