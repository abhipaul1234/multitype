-- Migration: Bulletproof Winner Calculation
-- Description: Ensures finalize_match_if_ready correctly applies the Final Score calculation using COALESCE to avoid NULL comparisons resulting in draws.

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
    v_p1_score NUMERIC := 0;
    v_p2_score NUMERIC := 0;
BEGIN
    SELECT status INTO v_match_status FROM public.matches WHERE id = p_match_id;

    IF v_match_status != 'active' THEN
        RETURN;
    END IF;

    SELECT count(*), count(finished_at) INTO v_player_count, v_finished_count
    FROM public.match_players
    WHERE match_id = p_match_id AND left_at IS NULL;

    IF v_player_count = 0 THEN
        UPDATE public.matches
        SET status = 'cancelled', winner_player_id = NULL, ended_at = now()
        WHERE id = p_match_id;
        RETURN;
    END IF;

    IF v_finished_count >= v_player_count THEN
        SELECT * INTO v_p1 FROM public.match_players WHERE match_id = p_match_id AND player_slot = 1 AND left_at IS NULL;
        SELECT * INTO v_p2 FROM public.match_players WHERE match_id = p_match_id AND player_slot = 2 AND left_at IS NULL;

        IF v_p1 IS NOT NULL AND v_p2 IS NOT NULL THEN
            -- Calculate Final Scores safely, treating NULLs as 0 to avoid NULL comparison bugs
            v_p1_score := ROUND((COALESCE(v_p1.final_wpm, 0) * (COALESCE(v_p1.final_accuracy, 0) / 100.0))::NUMERIC, 2);
            v_p2_score := ROUND((COALESCE(v_p2.final_wpm, 0) * (COALESCE(v_p2.final_accuracy, 0) / 100.0))::NUMERIC, 2);

            IF v_p1_score > v_p2_score THEN
                v_winner_id := v_p1.id;
            ELSIF v_p2_score > v_p1_score THEN
                v_winner_id := v_p2.id;
            ELSE
                v_winner_id := NULL; -- Draw
            END IF;
        ELSIF v_p1 IS NOT NULL THEN
            v_winner_id := v_p1.id;
        ELSIF v_p2 IS NOT NULL THEN
            v_winner_id := v_p2.id;
        END IF;

        UPDATE public.matches
        SET status = 'completed',
            winner_player_id = v_winner_id,
            ended_at = now()
        WHERE id = p_match_id;
    END IF;
END;
$$;
