-- Migration 013: Easy / Hard difficulty and shared match text
--
-- The text a match uses is persisted on the match row so every client renders the same text:
--   * difficulty = 'hard': passage_key ("PASSAGE 01".."PASSAGE 10") chosen server-side at random
--   * difficulty = 'easy': text_seed (31-bit integer) chosen server-side; clients generate the
--     lowercase word sequence from the seed with a deterministic generator
--     (src/components/typing/textSources.ts), so there is nothing to keep in sync at runtime.
--
-- Adds:
--   * matches.difficulty, matches.text_seed
--   * create_1v1_room_v2(display_name, difficulty)   (client RPC; the old 2-arg RPC is left intact)
--   * get_room_difficulty(room_code)                 (client RPC; lets a joiner see the room's
--                                                     difficulty before joining)
--   * create_rematch_match(...)                      (REPLACED: rematches inherit difficulty and
--                                                     get a fresh text; same signature as 010)
-- Does not touch join/ready/countdown/result/forfeit/points logic or any RLS policy.

-------------------------------------------------------------------------------
-- 1. Columns
-------------------------------------------------------------------------------
ALTER TABLE public.matches
    ADD COLUMN IF NOT EXISTS difficulty TEXT NOT NULL DEFAULT 'hard'
        CHECK (difficulty IN ('easy', 'hard'));

ALTER TABLE public.matches
    ADD COLUMN IF NOT EXISTS text_seed BIGINT;

-------------------------------------------------------------------------------
-- 2. create_1v1_room_v2
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_1v1_room_v2(p_display_name TEXT, p_difficulty TEXT DEFAULT 'hard')
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID;
    v_is_anon BOOLEAN;
    v_room_code TEXT;
    v_match_id UUID;
    v_collision_count INT := 0;
    v_difficulty TEXT;
    v_passage TEXT := NULL;
    v_seed BIGINT := NULL;
    v_prev_passage TEXT;
BEGIN
    v_uid := auth.uid();
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Not authenticated';
    END IF;

    IF p_display_name IS NULL OR trim(p_display_name) = '' THEN
        RAISE EXCEPTION 'Display name cannot be empty.';
    END IF;
    IF length(trim(p_display_name)) > 20 THEN
        RAISE EXCEPTION 'Display name is too long.';
    END IF;

    v_difficulty := lower(COALESCE(p_difficulty, 'hard'));
    IF v_difficulty NOT IN ('easy', 'hard') THEN
        RAISE EXCEPTION 'Invalid difficulty.';
    END IF;

    v_is_anon := COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false);

    IF v_difficulty = 'easy' THEN
        v_seed := floor(random() * 2147483647)::BIGINT;
    ELSE
        -- Random paragraph; avoid the one used by this player's previous room when possible.
        SELECT m.passage_key INTO v_prev_passage
        FROM public.matches m
        JOIN public.match_players mp ON mp.match_id = m.id
        WHERE (mp.user_id = v_uid OR mp.guest_id = v_uid)
          AND m.passage_key IS NOT NULL
        ORDER BY m.created_at DESC
        LIMIT 1;

        SELECT k INTO v_passage
        FROM unnest(ARRAY['PASSAGE 01','PASSAGE 02','PASSAGE 03','PASSAGE 04','PASSAGE 05',
                          'PASSAGE 06','PASSAGE 07','PASSAGE 08','PASSAGE 09','PASSAGE 10']) AS k
        WHERE k IS DISTINCT FROM v_prev_passage
        ORDER BY random()
        LIMIT 1;
    END IF;

    LOOP
        v_room_code := lpad(floor(random() * 10000)::text, 4, '0');

        BEGIN
            INSERT INTO public.matches (room_code, created_by_user_id, mode, status, passage_key, difficulty, text_seed)
            VALUES (
                v_room_code,
                CASE WHEN v_is_anon THEN NULL ELSE v_uid END,
                '1v1',
                'waiting',
                v_passage,
                v_difficulty,
                v_seed
            ) RETURNING id INTO v_match_id;

            EXIT;
        EXCEPTION WHEN unique_violation THEN
            -- room code collision on unique_active_room_code; try again
        END;

        v_collision_count := v_collision_count + 1;
        IF v_collision_count > 100 THEN
            RAISE EXCEPTION 'Could not generate unique room code. Too many active rooms.';
        END IF;
    END LOOP;

    INSERT INTO public.match_players (match_id, user_id, guest_id, display_name, player_slot, is_host)
    VALUES (
        v_match_id,
        CASE WHEN v_is_anon THEN NULL ELSE v_uid END,
        CASE WHEN v_is_anon THEN v_uid ELSE NULL END,
        trim(p_display_name),
        1,
        true
    );

    RETURN json_build_object('match_id', v_match_id, 'room_code', v_room_code, 'difficulty', v_difficulty);
END;
$$;
REVOKE ALL ON FUNCTION public.create_1v1_room_v2(TEXT, TEXT) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.create_1v1_room_v2(TEXT, TEXT) TO authenticated;

-------------------------------------------------------------------------------
-- 3. get_room_difficulty - preview before joining
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_room_difficulty(p_room_code TEXT)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID;
    v_difficulty TEXT;
    v_status TEXT;
BEGIN
    v_uid := auth.uid();
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Not authenticated';
    END IF;

    -- Only a joinable (waiting) room is described; nothing else about it is returned.
    SELECT difficulty, status INTO v_difficulty, v_status
    FROM public.matches
    WHERE room_code = p_room_code AND status = 'waiting'
    LIMIT 1;

    IF v_difficulty IS NULL THEN
        RETURN json_build_object('found', false);
    END IF;

    RETURN json_build_object('found', true, 'difficulty', v_difficulty);
END;
$$;
REVOKE ALL ON FUNCTION public.get_room_difficulty(TEXT) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.get_room_difficulty(TEXT) TO authenticated;

-------------------------------------------------------------------------------
-- 4. create_rematch_match: inherit difficulty, fresh text (replaces migration 010 version)
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_rematch_match(
    p_original_match_id UUID,
    p_host_player_id UUID,
    p_joiner_player_id UUID
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_host RECORD;
    v_joiner RECORD;
    v_orig_passage TEXT;
    v_difficulty TEXT;
    v_passage TEXT := NULL;
    v_seed BIGINT := NULL;
    v_new_id UUID;
    v_code TEXT;
    v_tries INT := 0;
BEGIN
    SELECT * INTO v_host FROM public.match_players WHERE id = p_host_player_id;
    SELECT * INTO v_joiner FROM public.match_players WHERE id = p_joiner_player_id;
    IF v_host.id IS NULL OR v_joiner.id IS NULL THEN
        RAISE EXCEPTION 'Rematch participants not found.';
    END IF;

    SELECT passage_key, difficulty INTO v_orig_passage, v_difficulty
    FROM public.matches WHERE id = p_original_match_id;
    v_difficulty := COALESCE(v_difficulty, 'hard');

    IF v_difficulty = 'easy' THEN
        v_seed := floor(random() * 2147483647)::BIGINT;
    ELSE
        -- Fresh paragraph, different from the last one whenever possible.
        SELECT k INTO v_passage
        FROM unnest(ARRAY['PASSAGE 01','PASSAGE 02','PASSAGE 03','PASSAGE 04','PASSAGE 05',
                          'PASSAGE 06','PASSAGE 07','PASSAGE 08','PASSAGE 09','PASSAGE 10']) AS k
        WHERE k IS DISTINCT FROM v_orig_passage
        ORDER BY random()
        LIMIT 1;
    END IF;

    LOOP
        v_code := lpad(floor(random() * 10000)::text, 4, '0');
        BEGIN
            INSERT INTO public.matches (room_code, created_by_user_id, mode, status, passage_key, difficulty, text_seed)
            VALUES (v_code, v_host.user_id, '1v1', 'waiting', v_passage, v_difficulty, v_seed)
            RETURNING id INTO v_new_id;
            EXIT;
        EXCEPTION WHEN unique_violation THEN
            -- room code collision; try another
        END;
        v_tries := v_tries + 1;
        IF v_tries > 100 THEN
            RAISE EXCEPTION 'Could not generate unique room code. Too many active rooms.';
        END IF;
    END LOOP;

    INSERT INTO public.match_players (match_id, user_id, guest_id, display_name, player_slot, is_host)
    VALUES (v_new_id, v_host.user_id, v_host.guest_id, v_host.display_name, 1, true);

    INSERT INTO public.match_players (match_id, user_id, guest_id, display_name, player_slot, is_host)
    VALUES (v_new_id, v_joiner.user_id, v_joiner.guest_id, v_joiner.display_name, 2, false);

    RETURN v_new_id;
END;
$$;
REVOKE ALL ON FUNCTION public.create_rematch_match(UUID, UUID, UUID) FROM public, anon, authenticated;

NOTIFY pgrst, 'reload schema';
