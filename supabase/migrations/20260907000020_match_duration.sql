-- Migration 020: selectable match duration (30 / 60 / 90 / 120 seconds) for 1v1 and team battles
--
-- `matches.duration_seconds` and `team_matches.duration_seconds` already existed (default 60) and every
-- server rule already reads them (result timing, overdue handling, team timeout), so only the creation
-- paths needed to accept a duration:
--   * create_1v1_room_v2(name, difficulty, duration)   (replaces the 2-argument version; duration defaults to 60)
--   * get_room_difficulty(code)                        (also returns the room's duration)
--   * create_rematch_match(...)                        (rematches inherit the duration)
--   * team_create_room(name, mode, difficulty, duration) (replaces the 3-argument version)
--   * team_rematch(match)                              (rematch inherits the duration)
-- The old overloads are dropped so named-argument calls cannot be ambiguous. Migration 018 made new
-- functions private by default, so every grant is explicit. Existing rows are all 60 and stay valid.

-------------------------------------------------------------------------------
-- 1. Allowed values
-------------------------------------------------------------------------------
ALTER TABLE public.matches DROP CONSTRAINT IF EXISTS matches_duration_allowed;
ALTER TABLE public.matches
    ADD CONSTRAINT matches_duration_allowed CHECK (duration_seconds IN (30, 60, 90, 120));
ALTER TABLE public.team_matches DROP CONSTRAINT IF EXISTS team_matches_duration_allowed;
ALTER TABLE public.team_matches
    ADD CONSTRAINT team_matches_duration_allowed CHECK (duration_seconds IN (30, 60, 90, 120));

-------------------------------------------------------------------------------
-- 2. 1v1 create (with duration)
-------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.create_1v1_room_v2(TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.create_1v1_room_v2(
    p_display_name TEXT,
    p_difficulty TEXT DEFAULT 'hard',
    p_duration_seconds INT DEFAULT 60
)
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
    v_duration INT;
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

    v_duration := COALESCE(p_duration_seconds, 60);
    IF v_duration NOT IN (30, 60, 90, 120) THEN
        RAISE EXCEPTION 'Invalid duration. Choose 30, 60, 90 or 120 seconds.';
    END IF;

    v_is_anon := COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false);

    IF v_difficulty = 'easy' THEN
        v_seed := floor(random() * 2147483647)::BIGINT;
    ELSE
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
            INSERT INTO public.matches (room_code, created_by_user_id, mode, status, passage_key, difficulty, text_seed, duration_seconds)
            VALUES (
                v_room_code,
                CASE WHEN v_is_anon THEN NULL ELSE v_uid END,
                '1v1',
                'waiting',
                v_passage,
                v_difficulty,
                v_seed,
                v_duration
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

    RETURN json_build_object('match_id', v_match_id, 'room_code', v_room_code,
                             'difficulty', v_difficulty, 'duration_seconds', v_duration);
END;
$$;
REVOKE ALL ON FUNCTION public.create_1v1_room_v2(TEXT, TEXT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_1v1_room_v2(TEXT, TEXT, INT) TO authenticated;

-------------------------------------------------------------------------------
-- 3. Room preview also reports the duration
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
    v_duration INT;
BEGIN
    v_uid := auth.uid();
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Not authenticated';
    END IF;

    SELECT difficulty, duration_seconds INTO v_difficulty, v_duration
    FROM public.matches
    WHERE room_code = p_room_code AND status = 'waiting'
    LIMIT 1;

    IF v_difficulty IS NULL THEN
        RETURN json_build_object('found', false);
    END IF;

    RETURN json_build_object('found', true, 'difficulty', v_difficulty, 'duration_seconds', v_duration);
END;
$$;
REVOKE ALL ON FUNCTION public.get_room_difficulty(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_room_difficulty(TEXT) TO authenticated;

-------------------------------------------------------------------------------
-- 4. 1v1 rematch inherits the duration (migration 013 version + duration)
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
    v_duration INT;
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

    SELECT passage_key, difficulty, duration_seconds INTO v_orig_passage, v_difficulty, v_duration
    FROM public.matches WHERE id = p_original_match_id;
    v_difficulty := COALESCE(v_difficulty, 'hard');
    v_duration := COALESCE(v_duration, 60);

    IF v_difficulty = 'easy' THEN
        v_seed := floor(random() * 2147483647)::BIGINT;
    ELSE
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
            INSERT INTO public.matches (room_code, created_by_user_id, mode, status, passage_key, difficulty, text_seed, duration_seconds)
            VALUES (v_code, v_host.user_id, '1v1', 'waiting', v_passage, v_difficulty, v_seed, v_duration)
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
REVOKE ALL ON FUNCTION public.create_rematch_match(UUID, UUID, UUID) FROM PUBLIC, anon, authenticated;

-------------------------------------------------------------------------------
-- 5. Team create (with duration)
-------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.team_create_room(TEXT, TEXT, TEXT);

CREATE OR REPLACE FUNCTION public.team_create_room(
    p_display_name TEXT, p_mode TEXT, p_difficulty TEXT, p_duration_seconds INT DEFAULT 60
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_anon BOOLEAN := COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false);
    v_name TEXT := trim(COALESCE(p_display_name, ''));
    v_duration INT := COALESCE(p_duration_seconds, 60);
    v_code TEXT;
    v_id UUID;
    v_tries INT := 0;
    v_passage TEXT;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
    IF p_mode NOT IN ('2v2', '1v2') THEN RAISE EXCEPTION 'Invalid mode.'; END IF;
    IF p_difficulty NOT IN ('easy', 'hard') THEN RAISE EXCEPTION 'Invalid difficulty.'; END IF;
    IF v_duration NOT IN (30, 60, 90, 120) THEN
        RAISE EXCEPTION 'Invalid duration. Choose 30, 60, 90 or 120 seconds.';
    END IF;
    IF v_name = '' OR length(v_name) > 20 THEN RAISE EXCEPTION 'Display name must be 1-20 characters.'; END IF;

    IF EXISTS (
        SELECT 1 FROM public.team_match_players p JOIN public.team_matches m ON m.id = p.match_id
         WHERE p.uid = v_uid AND p.left_at IS NULL AND m.status IN ('waiting', 'countdown', 'active')
    ) THEN
        RAISE EXCEPTION 'You are already in a team room. Leave it first.';
    END IF;

    v_passage := 'PASSAGE ' || lpad((1 + floor(random() * 10))::int::text, 2, '0');

    LOOP
        v_tries := v_tries + 1;
        IF v_tries > 25 THEN RAISE EXCEPTION 'Could not allocate a room code. Try again.'; END IF;
        v_code := lpad(floor(random() * 10000)::int::text, 4, '0');
        BEGIN
            INSERT INTO public.team_matches (room_code, mode, identity_kind, difficulty, passage_key, text_seed, duration_seconds)
            VALUES (
                v_code, p_mode, CASE WHEN v_anon THEN 'guest' ELSE 'registered' END, p_difficulty,
                CASE WHEN p_difficulty = 'hard' THEN v_passage END,
                CASE WHEN p_difficulty = 'easy' THEN floor(random() * 2147483647)::int END,
                v_duration
            ) RETURNING id INTO v_id;
            EXIT;
        EXCEPTION WHEN unique_violation THEN
            -- room code collision; try another
        END;
    END LOOP;

    INSERT INTO public.team_match_players (match_id, uid, is_guest, display_name, team, slot, is_host)
    VALUES (v_id, v_uid, v_anon, v_name, 'A', 1, true);

    RETURN json_build_object('match_id', v_id, 'room_code', v_code, 'duration_seconds', v_duration);
END;
$$;
REVOKE ALL ON FUNCTION public.team_create_room(TEXT, TEXT, TEXT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.team_create_room(TEXT, TEXT, TEXT, INT) TO authenticated;

-------------------------------------------------------------------------------
-- 6. Team rematch inherits the duration (migration 016 version + duration)
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.team_rematch(p_match_id UUID)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_old public.team_matches%ROWTYPE;
    v_me public.team_match_players%ROWTYPE;
    v_new UUID;
    v_new_row public.team_matches%ROWTYPE;
    v_code TEXT;
    v_tries INT := 0;
    v_passage TEXT;
    v_team TEXT;
    v_slot INT;
    v_prev_passage TEXT;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
    SELECT * INTO v_old FROM public.team_matches WHERE id = p_match_id FOR UPDATE;
    IF v_old.id IS NULL THEN RAISE EXCEPTION 'Match not found.'; END IF;
    IF v_old.status <> 'completed' THEN RAISE EXCEPTION 'The match is not finished.'; END IF;

    SELECT * INTO v_me FROM public.team_match_players
     WHERE match_id = p_match_id AND uid = v_uid AND left_at IS NULL;
    IF v_me.id IS NULL THEN RAISE EXCEPTION 'Only players of this match can request a rematch.'; END IF;
    IF v_me.left_results_at IS NOT NULL THEN RAISE EXCEPTION 'You left the results screen; rematch is unavailable.'; END IF;

    v_new := v_old.rematch_match_id;

    IF v_new IS NULL THEN
        v_prev_passage := v_old.passage_key;
        LOOP
            v_passage := 'PASSAGE ' || lpad((1 + floor(random() * 10))::int::text, 2, '0');
            EXIT WHEN v_passage IS DISTINCT FROM v_prev_passage OR v_tries > 20;
            v_tries := v_tries + 1;
        END LOOP;
        v_tries := 0;
        LOOP
            v_tries := v_tries + 1;
            IF v_tries > 25 THEN RAISE EXCEPTION 'Could not allocate a room code. Try again.'; END IF;
            v_code := lpad(floor(random() * 10000)::int::text, 4, '0');
            BEGIN
                INSERT INTO public.team_matches
                    (room_code, mode, identity_kind, difficulty, passage_key, text_seed, previous_match_id, duration_seconds)
                VALUES (
                    v_code, v_old.mode, v_old.identity_kind, v_old.difficulty,
                    CASE WHEN v_old.difficulty = 'hard' THEN v_passage END,
                    CASE WHEN v_old.difficulty = 'easy' THEN floor(random() * 2147483647)::int END,
                    v_old.id,
                    v_old.duration_seconds
                ) RETURNING id INTO v_new;
                EXIT;
            EXCEPTION WHEN unique_violation THEN
                -- retry with another code
            END;
        END LOOP;
        UPDATE public.team_matches SET rematch_match_id = v_new WHERE id = v_old.id;

        INSERT INTO public.team_match_players (match_id, uid, is_guest, display_name, team, slot, is_host)
        VALUES (v_new, v_uid, v_me.is_guest, v_me.display_name, v_me.team, v_me.slot, true);
    ELSIF NOT EXISTS (SELECT 1 FROM public.team_match_players
                       WHERE match_id = v_new AND uid = v_uid AND left_at IS NULL) THEN
        SELECT * INTO v_new_row FROM public.team_matches WHERE id = v_new FOR UPDATE;
        IF v_new_row.status <> 'waiting' THEN RAISE EXCEPTION 'The rematch room has already started.'; END IF;

        IF EXISTS (SELECT 1 FROM public.team_match_players
                    WHERE match_id = v_new AND left_at IS NULL AND team = v_me.team AND slot = v_me.slot) THEN
            SELECT s.team, s.slot INTO v_team, v_slot
              FROM public._team_seats(v_old.mode) s
             WHERE NOT EXISTS (SELECT 1 FROM public.team_match_players p
                                WHERE p.match_id = v_new AND p.left_at IS NULL AND p.team = s.team AND p.slot = s.slot)
             ORDER BY s.ord LIMIT 1;
        ELSE
            v_team := v_me.team;
            v_slot := v_me.slot;
        END IF;
        IF v_team IS NULL THEN RAISE EXCEPTION 'The rematch room is full.'; END IF;

        INSERT INTO public.team_match_players (match_id, uid, is_guest, display_name, team, slot)
        VALUES (v_new, v_uid, v_me.is_guest, v_me.display_name, v_team, v_slot);
        PERFORM public._team_reset_lineup(v_new);
    ELSE
        UPDATE public.team_match_players SET last_heartbeat_at = now()
         WHERE match_id = v_new AND uid = v_uid AND left_at IS NULL;
    END IF;

    RETURN json_build_object('match_id', v_new);
END;
$$;
REVOKE ALL ON FUNCTION public.team_rematch(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.team_rematch(UUID) TO authenticated;

NOTIFY pgrst, 'reload schema';
