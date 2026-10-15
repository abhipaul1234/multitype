-- Migration: 1v1 Final Score Winner Calculation
-- Description: Updates finalize_match_if_ready to use Final Score = WPM * (Accuracy / 100)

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
            -- Calculate Final Scores: ROUND(WPM * (Accuracy / 100.0), 2)
            -- We use 100.0 to ensure NUMERIC decimal arithmetic instead of integer division
            v_p1_score := ROUND((v_p1.final_wpm * (v_p1.final_accuracy / 100.0))::NUMERIC, 2);
            v_p2_score := ROUND((v_p2.final_wpm * (v_p2.final_accuracy / 100.0))::NUMERIC, 2);

            -- Standard KeyFury Win Condition: Higher Final Score
            IF v_p1_score > v_p2_score THEN
                v_winner_id := v_p1.id;
            ELSIF v_p2_score > v_p1_score THEN
                v_winner_id := v_p2.id;
            ELSE
                v_winner_id := NULL; -- Draw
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
