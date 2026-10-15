-- Migration 018: security hardening, result integrity and point-farming prevention
--
-- WHY (found by auditing migrations 000-017; the live database could not be inspected from the repo,
-- so every statement below is idempotent and tolerant of objects already being in the target state):
--
--   1. Migration 000 left direct-client INSERT policies on matches / match_players. A client could
--      therefore insert rows (matches, or itself as a participant of ANY match id it knew) without
--      going through the RPCs. Table privileges for anon/authenticated were also never reduced to
--      "SELECT only" (Supabase grants ALL on new public tables by default, RLS was the only gate).
--   2. Most RPCs were only revoked FROM PUBLIC. Supabase grants EXECUTE on new functions to anon and
--      authenticated directly, so anon kept EXECUTE on several of them (they fail on auth.uid() IS NULL,
--      but least privilege says they must not be callable at all).
--   3. set_match_active had no participant check (any signed-in user could flip any match).
--   4. set_player_ready allowed re-readying / un-readying INSIDE a running countdown, which reset or
--      cancelled the server-authoritative start time.
--   5. join_1v1_room looked rooms up among 'completed' matches too. Completed rooms are not covered by
--      the unique room-code index, so an old finished room with the same 4-digit code could shadow a
--      live one ("Room is no longer waiting").
--   6. submit_match_results accepted any WPM up to infinity and "progress = 100" at any time, and a
--      player who simply never submitted could keep a match active forever.
--   7. The +20 forfeit reward could be farmed by two cooperating accounts (forfeit, rematch, repeat).
--   8. Abandoned lobbies held their 4-digit room codes forever (code-exhaustion / squatting).
--   9. team_submit_result allowed a "full passage" finish after only 5 s and WPM up to 400.
--
-- Does NOT change: the Final Score rule, winner determination, rematch / friends / leaderboard /
-- avatar logic, the team scoring rule, the "team modes award no points" policy, RLS SELECT policies,
-- Realtime policies, or any historical migration. No new point rewards are introduced.

-------------------------------------------------------------------------------
-- 0. Tunable limits (single place; internal)
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._mt_cfg(p_key TEXT)
RETURNS NUMERIC
LANGUAGE sql IMMUTABLE
SET search_path = ''
AS $$
    SELECT CASE p_key
        WHEN 'max_wpm'                   THEN 350  -- above any sustained human 60 s typing speed
        WHEN 'min_full_passage_seconds'  THEN 20   -- shortest passage is ~590 chars: 20 s is ~354 WPM
        WHEN 'result_grace_seconds'      THEN 30   -- results accepted until duration + this; then 0-scored
        WHEN 'forfeit_min_seconds'       THEN 15   -- forfeit must happen this long after the start to pay
        WHEN 'forfeit_points'            THEN 20
        WHEN 'forfeit_pair_window_hours' THEN 24   -- one rewarded forfeit per account pair per window
        WHEN 'forfeit_daily_cap'         THEN 5    -- rewarded forfeits per winner per rolling 24 h
    END;
$$;

-------------------------------------------------------------------------------
-- 1. Private audit log (no client access)
-------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.security_events (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    kind       TEXT NOT NULL,
    user_id    UUID,
    match_id   UUID,
    detail     JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_security_events_created ON public.security_events (created_at DESC);
ALTER TABLE public.security_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.security_events FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public._mt_log_event(p_kind TEXT, p_user UUID, p_match UUID, p_detail JSONB)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
    INSERT INTO public.security_events (kind, user_id, match_id, detail)
    VALUES (p_kind, p_user, p_match, COALESCE(p_detail, '{}'::jsonb));
$$;

-------------------------------------------------------------------------------
-- 2. Tables: only SECURITY DEFINER RPCs may write; clients may only SELECT through RLS
-------------------------------------------------------------------------------
DO $$
DECLARE r RECORD;
BEGIN
    -- Drop every leftover non-SELECT policy (000: "Users can create matches",
    -- "Users can insert themselves as participants"; the UPDATE policy was already dropped in 001).
    FOR r IN
        SELECT policyname, tablename FROM pg_policies
         WHERE schemaname = 'public'
           AND tablename IN ('matches', 'match_players')
           AND cmd <> 'SELECT'
    LOOP
        EXECUTE format('DROP POLICY %I ON public.%I', r.policyname, r.tablename);
    END LOOP;
END
$$;

ALTER TABLE public.matches        ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.match_players  ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.matches       FROM anon, authenticated;
REVOKE ALL ON public.match_players FROM anon, authenticated;
GRANT SELECT ON public.matches       TO authenticated;   -- existing SELECT policies still apply
GRANT SELECT ON public.match_players TO authenticated;

-- Other tables are RPC-only already; restate defensively.
ALTER TABLE public.point_transactions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.point_transactions FROM anon, authenticated;
GRANT SELECT ON public.point_transactions TO authenticated;   -- own rows only (policy from 010)
REVOKE ALL ON public.rematch_requests FROM anon, authenticated;
REVOKE ALL ON public.player_codes     FROM anon, authenticated;
REVOKE ALL ON public.friendships      FROM anon, authenticated;
REVOKE ALL ON public.team_matches        FROM anon, authenticated;
REVOKE ALL ON public.team_match_players  FROM anon, authenticated;
REVOKE ALL ON public.team_swap_requests  FROM anon, authenticated;

-------------------------------------------------------------------------------
-- 3. Points ledger: remember who the reward came from (pair / cap rules)
-------------------------------------------------------------------------------
ALTER TABLE public.point_transactions ADD COLUMN IF NOT EXISTS counterpart_user_id UUID;

UPDATE public.point_transactions pt
   SET counterpart_user_id = (
        SELECT mp.user_id FROM public.match_players mp
         WHERE mp.match_id = pt.match_id AND mp.forfeited_at IS NOT NULL AND mp.user_id IS NOT NULL
         LIMIT 1)
 WHERE pt.counterpart_user_id IS NULL AND pt.match_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_point_transactions_user_time ON public.point_transactions (user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_point_transactions_counterpart ON public.point_transactions (counterpart_user_id, created_at);

-------------------------------------------------------------------------------
-- 4. Forfeit reward with anti-farming rules (internal)
-------------------------------------------------------------------------------
-- Returns true when a ledger row was written. A withheld reward never changes the match outcome.
CREATE OR REPLACE FUNCTION public._mt_award_forfeit_points(
    p_match_id UUID, p_winner UUID, p_forfeiter UUID,
    p_started_at TIMESTAMPTZ, p_forfeited_at TIMESTAMPTZ
) RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_reason TEXT := NULL;
    v_lo TEXT;
    v_hi TEXT;
    v_rows INT;
BEGIN
    IF p_winner IS NULL OR p_forfeiter IS NULL OR p_winner = p_forfeiter THEN
        RETURN false;
    END IF;

    -- Serialise all reward decisions touching either account (fixed order => no deadlocks), so the
    -- cap / pair checks below cannot be raced by concurrent matches.
    v_lo := least(p_winner::text, p_forfeiter::text);
    v_hi := greatest(p_winner::text, p_forfeiter::text);
    PERFORM pg_advisory_xact_lock(hashtextextended('mt_points:' || v_lo, 0));
    PERFORM pg_advisory_xact_lock(hashtextextended('mt_points:' || v_hi, 0));

    IF p_started_at IS NULL OR p_forfeited_at IS NULL
       OR p_forfeited_at < p_started_at + make_interval(secs => public._mt_cfg('forfeit_min_seconds')::float8) THEN
        v_reason := 'forfeit_too_early';
    ELSIF EXISTS (
        SELECT 1 FROM public.point_transactions t
         WHERE t.reason = 'opponent_forfeited'
           AND t.created_at > now() - make_interval(hours => public._mt_cfg('forfeit_pair_window_hours')::int)
           AND ((t.user_id = p_winner    AND t.counterpart_user_id = p_forfeiter)
             OR (t.user_id = p_forfeiter AND t.counterpart_user_id = p_winner))
    ) THEN
        v_reason := 'pair_cooldown';
    ELSIF (
        SELECT count(*) FROM public.point_transactions t
         WHERE t.user_id = p_winner AND t.reason = 'opponent_forfeited'
           AND t.created_at > now() - interval '24 hours'
    ) >= public._mt_cfg('forfeit_daily_cap') THEN
        v_reason := 'daily_cap';
    END IF;

    IF v_reason IS NOT NULL THEN
        PERFORM public._mt_log_event('forfeit_reward_withheld', p_winner, p_match_id,
                                     jsonb_build_object('reason', v_reason));
        RETURN false;
    END IF;

    INSERT INTO public.point_transactions (user_id, match_id, reason, points, counterpart_user_id)
    VALUES (p_winner, p_match_id, 'opponent_forfeited', public._mt_cfg('forfeit_points')::int, p_forfeiter)
    ON CONFLICT (match_id, reason) DO NOTHING;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    RETURN v_rows > 0;
END;
$$;

-------------------------------------------------------------------------------
-- 5. finalize_match_if_ready: migration 010 logic, reward now goes through the rules above
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.finalize_match_if_ready(p_match_id UUID)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_match_status TEXT;
    v_started_at TIMESTAMPTZ;
    v_finished_count INT;
    v_player_count INT;
    v_p1 RECORD;
    v_p2 RECORD;
    v_winner_id UUID;
    v_p1_score NUMERIC;
    v_p2_score NUMERIC;
    v_f_id UUID;
    v_f_user UUID;
    v_f_guest UUID;
    v_f_at TIMESTAMPTZ;
    v_w_id UUID;
    v_w_user UUID;
    v_w_guest UUID;
BEGIN
    -- Callers hold the matches row lock.
    SELECT status, started_at INTO v_match_status, v_started_at FROM public.matches WHERE id = p_match_id;

    IF v_match_status IS NULL OR v_match_status NOT IN ('active', 'countdown') THEN
        RETURN;
    END IF;

    ---------------------------------------------------------------------------
    -- Explicit forfeit: the opponent wins immediately, no second result needed.
    ---------------------------------------------------------------------------
    SELECT id, user_id, guest_id, forfeited_at INTO v_f_id, v_f_user, v_f_guest, v_f_at
    FROM public.match_players
    WHERE match_id = p_match_id AND forfeited_at IS NOT NULL AND left_at IS NULL
    ORDER BY forfeited_at
    LIMIT 1;

    IF v_f_id IS NOT NULL THEN
        SELECT id, user_id, guest_id INTO v_w_id, v_w_user, v_w_guest
        FROM public.match_players
        WHERE match_id = p_match_id AND id <> v_f_id AND left_at IS NULL
        ORDER BY player_slot
        LIMIT 1;

        IF v_w_id IS NULL THEN
            UPDATE public.matches
            SET status = 'cancelled', winner_player_id = NULL, ended_at = now()
            WHERE id = p_match_id;
            RETURN;
        END IF;

        UPDATE public.matches
        SET status = 'completed', winner_player_id = v_w_id, ended_at = now()
        WHERE id = p_match_id AND status IN ('active', 'countdown');

        -- Reward only on the completing transition, only registered-vs-registered, and only when the
        -- anti-farming rules (minimum play time, pair cooldown, daily cap) allow it.
        IF FOUND THEN
            IF v_w_user IS NOT NULL AND v_w_guest IS NULL
               AND v_f_user IS NOT NULL AND v_f_guest IS NULL
               AND (
                    SELECT count(*) FROM auth.users u
                    WHERE u.id IN (v_w_user, v_f_user)
                      AND COALESCE(u.is_anonymous, false) = false
               ) = 2
            THEN
                PERFORM public._mt_award_forfeit_points(p_match_id, v_w_user, v_f_user, v_started_at, v_f_at);
            END IF;
        END IF;
        RETURN;
    END IF;

    ---------------------------------------------------------------------------
    -- Normal completion (unchanged from migrations 009/010)
    ---------------------------------------------------------------------------
    SELECT count(*), count(finished_at) INTO v_player_count, v_finished_count
    FROM public.match_players
    WHERE match_id = p_match_id AND left_at IS NULL;

    IF v_player_count = 0 THEN
        UPDATE public.matches
        SET status = 'cancelled', winner_player_id = NULL, ended_at = now()
        WHERE id = p_match_id;
        RETURN;
    END IF;

    IF v_finished_count < v_player_count THEN
        RETURN;
    END IF;

    SELECT * INTO v_p1 FROM public.match_players
    WHERE match_id = p_match_id AND player_slot = 1 AND left_at IS NULL;

    SELECT * INTO v_p2 FROM public.match_players
    WHERE match_id = p_match_id AND player_slot = 2 AND left_at IS NULL;

    IF v_p1.id IS NOT NULL AND v_p2.id IS NOT NULL THEN
        IF v_p1.final_wpm IS NULL OR v_p1.final_accuracy IS NULL
           OR v_p2.final_wpm IS NULL OR v_p2.final_accuracy IS NULL THEN
            RAISE WARNING 'finalize_match_if_ready: match % has finished players with missing metrics; not finalizing.', p_match_id;
            RETURN;
        END IF;

        v_p1_score := ROUND((v_p1.final_wpm * (v_p1.final_accuracy / 100.0))::NUMERIC, 2);
        v_p2_score := ROUND((v_p2.final_wpm * (v_p2.final_accuracy / 100.0))::NUMERIC, 2);

        IF v_p1_score > v_p2_score THEN
            v_winner_id := v_p1.id;
        ELSIF v_p2_score > v_p1_score THEN
            v_winner_id := v_p2.id;
        ELSE
            v_winner_id := NULL;
        END IF;

    ELSIF v_p1.id IS NOT NULL THEN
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
        RAISE WARNING 'finalize_match_if_ready: match % has no active player in slot 1 or 2; not finalizing.', p_match_id;
        RETURN;
    END IF;

    UPDATE public.matches
    SET status = 'completed', winner_player_id = v_winner_id, ended_at = now()
    WHERE id = p_match_id AND status IN ('active', 'countdown');
END;
$$;

-------------------------------------------------------------------------------
-- 6. Overdue matches: a player who never submits can no longer hold a match open
-------------------------------------------------------------------------------
-- Caller holds the matches row lock. Players with no result after duration + grace get a 0 result.
CREATE OR REPLACE FUNCTION public._mt_resolve_overdue(p_match_id UUID)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_status TEXT;
    v_started TIMESTAMPTZ;
    v_duration INT;
    v_rows INT;
BEGIN
    SELECT status, started_at, duration_seconds INTO v_status, v_started, v_duration
    FROM public.matches WHERE id = p_match_id;

    IF v_status IS NULL OR v_status NOT IN ('active', 'countdown') OR v_started IS NULL THEN
        RETURN false;
    END IF;
    IF now() <= v_started + make_interval(secs => (v_duration + public._mt_cfg('result_grace_seconds'))::float8) THEN
        RETURN false;
    END IF;

    UPDATE public.match_players
       SET final_wpm = 0, final_accuracy = 0, final_progress = 0, finished_at = now()
     WHERE match_id = p_match_id AND left_at IS NULL AND finished_at IS NULL AND forfeited_at IS NULL;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows > 0 THEN
        PERFORM public._mt_log_event('match_overdue_zero_scored', NULL, p_match_id,
                                     jsonb_build_object('players', v_rows));
    END IF;

    PERFORM public.finalize_match_if_ready(p_match_id);
    RETURN true;
END;
$$;

-------------------------------------------------------------------------------
-- 7. submit_match_results: plausibility limits (score rule unchanged)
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
    v_elapsed NUMERIC;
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

    -- Idempotent: metrics are written once and never overwritten.
    IF NOT v_has_finished THEN
        UPDATE public.match_players
        SET final_wpm = p_final_wpm,
            final_accuracy = p_final_accuracy,
            final_progress = p_final_progress,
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
-- 8. cleanup_stale_players: migration 004 logic + overdue resolution
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cleanup_stale_players(p_match_id UUID)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID;
    v_match_status TEXT;
    v_stale_player RECORD;
BEGIN
    v_uid := auth.uid();
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Not authenticated';
    END IF;

    IF NOT public.is_match_participant(p_match_id) THEN
        RAISE EXCEPTION 'Not an active participant';
    END IF;

    SELECT status INTO v_match_status FROM public.matches WHERE id = p_match_id FOR UPDATE;

    FOR v_stale_player IN
        SELECT id, is_host
        FROM public.match_players
        WHERE match_id = p_match_id
          AND left_at IS NULL
          AND last_heartbeat_at < now() - interval '15 seconds'
        FOR UPDATE
    LOOP
        UPDATE public.match_players
        SET left_at = now(), ready_at = NULL
        WHERE id = v_stale_player.id;

        IF v_match_status NOT IN ('active', 'completed') THEN
            IF v_stale_player.is_host THEN
                UPDATE public.matches
                SET status = 'cancelled'
                WHERE id = p_match_id;
                RETURN;
            ELSE
                UPDATE public.matches
                SET status = 'waiting', started_at = NULL
                WHERE id = p_match_id;
            END IF;
        END IF;
    END LOOP;

    IF v_match_status = 'active' THEN
        PERFORM public.finalize_match_if_ready(p_match_id);
        PERFORM public._mt_resolve_overdue(p_match_id);
    END IF;
END;
$$;

-------------------------------------------------------------------------------
-- 9. set_match_active: participants only, tighter early-activation window
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_match_active(p_match_id UUID)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID;
BEGIN
    v_uid := auth.uid();
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Not authenticated';
    END IF;

    IF NOT public.is_match_participant(p_match_id) THEN
        RAISE EXCEPTION 'Not an active participant';
    END IF;

    UPDATE public.matches
    SET status = 'active'
    WHERE id = p_match_id
      AND status = 'countdown'
      AND started_at <= now() + interval '2 seconds';
END;
$$;

-------------------------------------------------------------------------------
-- 10. set_player_ready: the countdown cannot be reset or cancelled once it has begun
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_player_ready(p_match_id UUID, p_is_ready BOOLEAN)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID;
    v_player_id UUID;
    v_ready_count INT;
    v_player_count INT;
    v_new_status TEXT;
    v_started_at TIMESTAMPTZ;
    v_match_status TEXT;
BEGIN
    v_uid := auth.uid();
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Not authenticated';
    END IF;
    IF p_is_ready IS NULL THEN
        RAISE EXCEPTION 'Ready state required.';
    END IF;

    SELECT status, started_at INTO v_match_status, v_started_at
    FROM public.matches WHERE id = p_match_id FOR UPDATE;

    IF v_match_status IS NULL THEN
        RAISE EXCEPTION 'Match not found.';
    END IF;
    IF v_match_status NOT IN ('waiting', 'ready', 'countdown') THEN
        RAISE EXCEPTION 'Match has already progressed past the ready phase.';
    END IF;

    SELECT id INTO v_player_id
    FROM public.match_players
    WHERE match_id = p_match_id
      AND (user_id = v_uid OR guest_id = v_uid)
      AND left_at IS NULL
    FOR UPDATE;

    IF v_player_id IS NULL THEN
        RAISE EXCEPTION 'You are not an active participant in this match.';
    END IF;

    -- Both players are ready and the server start time is fixed: nothing may move it.
    IF v_match_status = 'countdown' THEN
        RETURN json_build_object('status', v_match_status, 'started_at', v_started_at);
    END IF;

    UPDATE public.match_players
    SET ready_at = CASE WHEN p_is_ready THEN now() ELSE NULL END
    WHERE id = v_player_id;

    SELECT count(*), count(ready_at)
    INTO v_player_count, v_ready_count
    FROM public.match_players
    WHERE match_id = p_match_id AND left_at IS NULL;

    IF v_ready_count = 0 THEN
        v_new_status := 'waiting';
        v_started_at := NULL;
    ELSIF v_ready_count = 1 THEN
        v_new_status := 'ready';
        v_started_at := NULL;
    ELSIF v_ready_count = 2 AND v_player_count = 2 THEN
        v_new_status := 'countdown';
        v_started_at := now() + interval '5 seconds';
    ELSE
        v_new_status := 'waiting';
        v_started_at := NULL;
    END IF;

    UPDATE public.matches
    SET status = v_new_status, started_at = v_started_at
    WHERE id = p_match_id;

    RETURN json_build_object('status', v_new_status, 'started_at', v_started_at);
END;
$$;

-------------------------------------------------------------------------------
-- 11. join_1v1_room: only live rooms can be looked up
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.join_1v1_room(p_room_code TEXT, p_display_name TEXT)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID;
    v_is_anon BOOLEAN;
    v_match_id UUID;
    v_status TEXT;
    v_player_count INT;
BEGIN
    v_uid := auth.uid();
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Not authenticated';
    END IF;

    IF p_room_code IS NULL OR p_room_code !~ '^[0-9]{4}$' THEN
        RAISE EXCEPTION 'Room code must be 4 digits.';
    END IF;
    IF p_display_name IS NULL OR trim(p_display_name) = '' THEN
        RAISE EXCEPTION 'Display name cannot be empty.';
    END IF;
    IF length(trim(p_display_name)) > 20 THEN
        RAISE EXCEPTION 'Display name is too long.';
    END IF;

    v_is_anon := COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false);

    -- Same status set as the unique_active_room_code index: at most one row can match, and finished
    -- rooms (which may share a code) can never shadow a live room.
    SELECT id, status INTO v_match_id, v_status
    FROM public.matches
    WHERE room_code = p_room_code
      AND status IN ('waiting', 'ready', 'countdown', 'active')
    FOR UPDATE;

    IF v_match_id IS NULL THEN
        RAISE EXCEPTION 'Room not found.';
    END IF;

    -- Reconnection for an existing participant (never into a running match)
    IF public.is_match_participant(v_match_id) THEN
        IF v_status = 'active' THEN
            RAISE EXCEPTION 'Cannot rejoin an active or completed match.';
        END IF;

        UPDATE public.match_players
        SET last_heartbeat_at = now()
        WHERE match_id = v_match_id AND (user_id = v_uid OR guest_id = v_uid) AND left_at IS NULL;

        RETURN json_build_object('match_id', v_match_id);
    END IF;

    IF v_status <> 'waiting' THEN
        RAISE EXCEPTION 'Room is no longer waiting.';
    END IF;

    SELECT count(*) INTO v_player_count
    FROM public.match_players
    WHERE match_id = v_match_id AND left_at IS NULL;

    IF v_player_count >= 2 THEN
        RAISE EXCEPTION 'Room is full.';
    END IF;

    INSERT INTO public.match_players (match_id, user_id, guest_id, display_name, player_slot, is_host)
    VALUES (
        v_match_id,
        CASE WHEN v_is_anon THEN NULL ELSE v_uid END,
        CASE WHEN v_is_anon THEN v_uid ELSE NULL END,
        trim(p_display_name),
        2,
        false
    );

    RETURN json_build_object('match_id', v_match_id);
END;
$$;

-------------------------------------------------------------------------------
-- 12. Room-code hygiene: a host keeps one open lobby; abandoned rooms release their codes
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._mt_tidy_open_rooms()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    -- (a) the new host's own earlier lobbies that have not started
    UPDATE public.matches m
       SET status = 'cancelled', ended_at = now()
     WHERE m.id <> NEW.match_id
       AND m.status IN ('waiting', 'ready')
       AND EXISTS (
            SELECT 1 FROM public.match_players h
             WHERE h.match_id = m.id AND h.is_host AND h.left_at IS NULL
               AND ((NEW.user_id IS NOT NULL AND h.user_id = NEW.user_id)
                 OR (NEW.guest_id IS NOT NULL AND h.guest_id = NEW.guest_id)));

    -- (b) lobbies nobody has touched for 2 minutes, and matches stuck 'active' for 10 minutes
    UPDATE public.matches m
       SET status = 'cancelled', ended_at = now()
     WHERE m.id <> NEW.match_id
       AND (
            (m.status IN ('waiting', 'ready', 'countdown')
             AND m.created_at < now() - interval '2 minutes'
             AND NOT EXISTS (SELECT 1 FROM public.match_players p
                              WHERE p.match_id = m.id AND p.left_at IS NULL
                                AND p.last_heartbeat_at > now() - interval '2 minutes'))
         OR (m.status = 'active' AND m.started_at < now() - interval '10 minutes')
       );

    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS mt_tidy_open_rooms ON public.match_players;
CREATE TRIGGER mt_tidy_open_rooms
    AFTER INSERT ON public.match_players
    FOR EACH ROW WHEN (NEW.is_host)
    EXECUTE FUNCTION public._mt_tidy_open_rooms();

CREATE OR REPLACE FUNCTION public._mt_tidy_team_rooms()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    UPDATE public.team_matches t
       SET status = 'cancelled', ended_at = now()
     WHERE t.id <> NEW.id
       AND (
            (t.status IN ('waiting', 'countdown')
             AND t.created_at < now() - interval '2 minutes'
             AND NOT EXISTS (SELECT 1 FROM public.team_match_players p
                              WHERE p.match_id = t.id AND p.left_at IS NULL
                                AND p.last_heartbeat_at > now() - interval '2 minutes'))
         OR (t.status = 'active' AND t.started_at < now() - interval '10 minutes')
       );
    RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS mt_tidy_team_rooms ON public.team_matches;
CREATE TRIGGER mt_tidy_team_rooms
    AFTER INSERT ON public.team_matches
    FOR EACH ROW
    EXECUTE FUNCTION public._mt_tidy_team_rooms();

-------------------------------------------------------------------------------
-- 13. Team battles: same plausibility limits as 1v1 (no points, scoring rule unchanged)
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.team_submit_result(
    p_match_id UUID, p_wpm NUMERIC, p_accuracy NUMERIC, p_progress NUMERIC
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

    UPDATE public.team_match_players
       SET final_wpm = p_wpm, final_accuracy = p_accuracy, final_progress = p_progress, finished_at = now()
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
-- 14. Execute-grant audit (runs last so it also covers every function above)
--     Client-callable RPCs: authenticated only (guests are 'authenticated' via anonymous sign-in).
--     Everything else in public (internal helpers, triggers): no API role may execute it.
-------------------------------------------------------------------------------
DO $$
DECLARE
    r RECORD;
    v_client TEXT[] := ARRAY[
        'create_1v1_room', 'create_1v1_room_v2', 'join_1v1_room', 'get_room_difficulty',
        'set_player_ready', 'leave_1v1_room', 'lobby_heartbeat', 'cleanup_stale_players',
        'set_match_active', 'submit_match_results', 'forfeit_match',
        'request_rematch', 'respond_rematch', 'cancel_rematch_request', 'get_rematch_state',
        'leave_results_screen', 'get_or_create_player_code', 'get_match_avatars',
        'friends_search', 'friends_send_request', 'friends_respond', 'friends_cancel',
        'friends_remove', 'friends_overview', 'friends_leaderboard',
        'team_create_room', 'team_join_room', 'team_get_state', 'team_heartbeat',
        'team_set_ready', 'team_request_swap', 'team_respond_swap', 'team_cancel_swap',
        'team_leave', 'team_forfeit', 'team_submit_result', 'team_rematch',
        'is_match_participant', 'is_team_participant'   -- used inside Realtime policies
    ];
BEGIN
    FOR r IN
        SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS args
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public'
           AND p.prokind = 'f'
           AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
    LOOP
        IF r.proname = ANY (v_client) THEN
            EXECUTE format('REVOKE ALL ON FUNCTION public.%I(%s) FROM PUBLIC, anon', r.proname, r.args);
            EXECUTE format('GRANT EXECUTE ON FUNCTION public.%I(%s) TO authenticated', r.proname, r.args);
        ELSE
            EXECUTE format('REVOKE ALL ON FUNCTION public.%I(%s) FROM PUBLIC, anon, authenticated', r.proname, r.args);
        END IF;
    END LOOP;
END
$$;

-- Future functions created by this role are private unless a migration grants them explicitly.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated;

NOTIFY pgrst, 'reload schema';
