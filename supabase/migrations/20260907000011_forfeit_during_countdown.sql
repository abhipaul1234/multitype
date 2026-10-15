-- Migration 011: allow an explicit forfeit during the pre-start countdown
--
-- Problem: forfeit_match (migration 010) rejected any call before started_at
-- ("Match has not started yet."), and a player who left during the 5-second
-- countdown via leave_1v1_room reset the room to 'waiting', so the opponent --
-- whose client had already moved on to the arena -- got "Match is not in
-- progress. Current status: waiting" and no win.
--
-- Change: forfeit_match now also accepts status 'countdown' regardless of
-- started_at. The central finalizer (finalize_match_if_ready, migration 010)
-- already handles status 'countdown' + forfeited_at: the opponent wins
-- immediately, and the 20-point award keeps its registered-vs-registered rule
-- and its UNIQUE(match_id, reason) idempotency.
--
-- Nothing else changes: same signature, same SECURITY DEFINER / search_path,
-- same grants, finalize_match_if_ready is NOT modified.

CREATE OR REPLACE FUNCTION public.forfeit_match(p_match_id UUID)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID;
    v_match RECORD;
    v_player_id UUID;
    v_status TEXT;
    v_winner UUID;
    v_awarded BOOLEAN;
BEGIN
    v_uid := auth.uid();
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;

    SELECT * INTO v_match FROM public.matches WHERE id = p_match_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Match not found.'; END IF;

    -- Already decided: never change the winner or award again.
    IF v_match.status = 'completed' THEN
        RETURN json_build_object('status', 'completed', 'winner_id', v_match.winner_player_id, 'already_completed', true);
    END IF;

    -- 'countdown' (both players ready, start time not reached yet) and 'active' are in progress.
    IF v_match.status NOT IN ('active', 'countdown') THEN
        RAISE EXCEPTION 'Match is not in progress. Current status: %', v_match.status;
    END IF;

    SELECT id INTO v_player_id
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

    UPDATE public.match_players
    SET forfeited_at = now()
    WHERE id = v_player_id AND forfeited_at IS NULL;

    PERFORM public.finalize_match_if_ready(p_match_id);

    SELECT status, winner_player_id INTO v_status, v_winner
    FROM public.matches WHERE id = p_match_id;

    SELECT EXISTS (
        SELECT 1 FROM public.point_transactions
        WHERE match_id = p_match_id AND reason = 'opponent_forfeited'
    ) INTO v_awarded;

    RETURN json_build_object('status', v_status, 'winner_id', v_winner, 'points_awarded', v_awarded);
END;
$$;

REVOKE ALL ON FUNCTION public.forfeit_match(UUID) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.forfeit_match(UUID) TO authenticated;

-- Ask PostgREST to refresh its schema cache so the RPC is resolvable immediately.
NOTIFY pgrst, 'reload schema';
