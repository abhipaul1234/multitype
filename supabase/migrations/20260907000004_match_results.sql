-- Migration: 1v1 Match Results & Finalization
-- Description: Creates centralized match finalization, submit_match_results, and updates cleanup_stale_players.

-------------------------------------------------------------------------------
-- 1. Internal Shared Function: finalize_match_if_ready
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
BEGIN
    -- This function assumes the match row is already locked by the caller.
    SELECT status INTO v_match_status FROM public.matches WHERE id = p_match_id;

    IF v_match_status != 'active' THEN
        RETURN;
    END IF;

    -- Check how many active players exist, and how many have submitted results
    SELECT count(*), count(finished_at) INTO v_player_count, v_finished_count
    FROM public.match_players
    WHERE match_id = p_match_id AND left_at IS NULL;

    -- Explicitly handle the edge case where both players disconnected
    IF v_player_count = 0 THEN
        UPDATE public.matches
        SET status = 'cancelled',
            winner_player_id = NULL,
            ended_at = now()
        WHERE id = p_match_id;
        RETURN;
    END IF;

    -- Finalization Condition:
    -- 1) Both active participants submitted results (v_player_count=2, v_finished_count=2)
    -- 2) One participant submitted results and opponent has securely left (v_player_count=1, v_finished_count=1)
    IF v_finished_count >= v_player_count THEN
        
        -- Get the remaining active slots
        SELECT * INTO v_p1 FROM public.match_players WHERE match_id = p_match_id AND player_slot = 1 AND left_at IS NULL;
        SELECT * INTO v_p2 FROM public.match_players WHERE match_id = p_match_id AND player_slot = 2 AND left_at IS NULL;

        IF v_p1 IS NOT NULL AND v_p2 IS NOT NULL THEN
            -- Standard KeyFury Win Condition
            IF v_p1.final_wpm > v_p2.final_wpm THEN
                v_winner_id := v_p1.id;
            ELSIF v_p2.final_wpm > v_p1.final_wpm THEN
                v_winner_id := v_p2.id;
            ELSE
                IF v_p1.final_accuracy > v_p2.final_accuracy THEN
                    v_winner_id := v_p1.id;
                ELSIF v_p2.final_accuracy > v_p1.final_accuracy THEN
                    v_winner_id := v_p2.id;
                ELSE
                    v_winner_id := NULL; -- Draw
                END IF;
            END IF;
        ELSIF v_p1 IS NOT NULL THEN
            v_winner_id := v_p1.id; -- Opponent left
        ELSIF v_p2 IS NOT NULL THEN
            v_winner_id := v_p2.id; -- Opponent left
        END IF;

        -- Finalize Match
        UPDATE public.matches
        SET status = 'completed',
            winner_player_id = v_winner_id,
            ended_at = now()
        WHERE id = p_match_id;
    END IF;
END;
$$;
-- Internal function only, no direct access
REVOKE ALL ON FUNCTION public.finalize_match_if_ready(UUID) FROM public;


-------------------------------------------------------------------------------
-- 2. Update cleanup_stale_players to support active matches safely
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

    -- Caller must be an active participant
    IF NOT public.is_match_participant(p_match_id) THEN
        RAISE EXCEPTION 'Not an active participant';
    END IF;

    -- Lock match row first
    SELECT status INTO v_match_status FROM public.matches WHERE id = p_match_id FOR UPDATE;
    
    -- Iterate through players in this match who have not sent a heartbeat in 15 seconds
    FOR v_stale_player IN 
        SELECT id, is_host 
        FROM public.match_players
        WHERE match_id = p_match_id 
          AND left_at IS NULL
          AND last_heartbeat_at < now() - interval '15 seconds'
        FOR UPDATE
    LOOP
        -- Mark as left securely
        UPDATE public.match_players
        SET left_at = now(), ready_at = NULL
        WHERE id = v_stale_player.id;

        -- If match is waiting/ready/countdown, revert to waiting or cancel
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

    -- If match is active, attempt finalization since player count changed
    IF v_match_status = 'active' THEN
        PERFORM public.finalize_match_if_ready(p_match_id);
    END IF;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.cleanup_stale_players(UUID) FROM public;
REVOKE EXECUTE ON FUNCTION public.cleanup_stale_players(UUID) FROM anon;
GRANT EXECUTE ON FUNCTION public.cleanup_stale_players(UUID) TO authenticated;


-------------------------------------------------------------------------------
-- 3. New RPC: submit_match_results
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
BEGIN
    v_uid := auth.uid();
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;

    IF p_final_wpm IS NULL OR p_final_accuracy IS NULL OR p_final_progress IS NULL THEN
        RAISE EXCEPTION 'Metrics cannot be null.';
    END IF;

    -- Validate bounds to prevent garbage submissions
    IF p_final_wpm < 0 OR p_final_accuracy < 0 OR p_final_accuracy > 100 OR p_final_progress < 0 OR p_final_progress > 100 THEN
        RAISE EXCEPTION 'Invalid metric bounds.';
    END IF;

    -- Lock match
    SELECT * INTO v_match FROM public.matches WHERE id = p_match_id FOR UPDATE;
    
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Match not found.';
    END IF;

    IF v_match.status NOT IN ('active', 'completed') THEN
        RAISE EXCEPTION 'Match is not active or completed.';
    END IF;

    -- If match is already completed, just return authoritative state
    IF v_match.status = 'completed' THEN
        RETURN json_build_object('status', 'completed', 'winner_id', v_match.winner_player_id);
    END IF;

    -- Enforce timing rules for active matches
    IF p_final_progress < 100 AND now() < (v_match.started_at + (v_match.duration_seconds || ' seconds')::interval) THEN
        RAISE EXCEPTION 'Premature result submission. Timer has not expired and passage is not complete.';
    END IF;

    -- Find the participant row for the caller securely matching identity rule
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

    -- Idempotent update: only update stats if not already finished
    IF NOT v_has_finished THEN
        UPDATE public.match_players
        SET final_wpm = p_final_wpm,
            final_accuracy = p_final_accuracy,
            final_progress = p_final_progress,
            finished_at = now()
        WHERE id = v_player_id;
    END IF;

    -- Attempt centralized finalization
    PERFORM public.finalize_match_if_ready(p_match_id);

    -- Reload match status in case it was finalized
    SELECT status, winner_player_id INTO v_match.status, v_match.winner_player_id 
    FROM public.matches WHERE id = p_match_id;

    RETURN json_build_object('status', v_match.status, 'winner_id', v_match.winner_player_id);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.submit_match_results(UUID, NUMERIC, NUMERIC, NUMERIC) FROM public;
REVOKE EXECUTE ON FUNCTION public.submit_match_results(UUID, NUMERIC, NUMERIC, NUMERIC) FROM anon;
GRANT EXECUTE ON FUNCTION public.submit_match_results(UUID, NUMERIC, NUMERIC, NUMERIC) TO authenticated;
