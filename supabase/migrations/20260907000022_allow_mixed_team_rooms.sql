-- 022: Anyone can join any team room (1v1 already allowed this).
-- Removes the "This room is for registered/guest players only." check from team_join_room, so guests and
-- registered players can play together in 2v2 / 1v2. Everything else is identical to migration 016.
-- (Team modes award no points, so mixing cannot be used for point farming.)

CREATE OR REPLACE FUNCTION public.team_join_room(p_room_code TEXT, p_display_name TEXT)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_anon BOOLEAN := COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false);
    v_name TEXT := trim(COALESCE(p_display_name, ''));
    v_m public.team_matches%ROWTYPE;
    v_team TEXT;
    v_slot INT;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
    IF p_room_code IS NULL OR p_room_code !~ '^[0-9]{4}$' THEN RAISE EXCEPTION 'Room code must be 4 digits.'; END IF;
    IF v_name = '' OR length(v_name) > 20 THEN RAISE EXCEPTION 'Display name must be 1-20 characters.'; END IF;

    SELECT * INTO v_m FROM public.team_matches
     WHERE room_code = p_room_code AND status IN ('waiting', 'countdown', 'active')
     FOR UPDATE;
    IF v_m.id IS NULL THEN RAISE EXCEPTION 'Room not found.'; END IF;

    -- Reconnect: already seated -> same seat, refresh heartbeat.
    IF EXISTS (SELECT 1 FROM public.team_match_players
                WHERE match_id = v_m.id AND uid = v_uid AND left_at IS NULL) THEN
        UPDATE public.team_match_players SET last_heartbeat_at = now()
         WHERE match_id = v_m.id AND uid = v_uid AND left_at IS NULL;
        RETURN json_build_object('match_id', v_m.id, 'room_code', v_m.room_code);
    END IF;

    IF v_m.status <> 'waiting' THEN RAISE EXCEPTION 'This room has already started.'; END IF;

    IF EXISTS (
        SELECT 1 FROM public.team_match_players p JOIN public.team_matches m ON m.id = p.match_id
         WHERE p.uid = v_uid AND p.left_at IS NULL AND m.status IN ('waiting', 'countdown', 'active')
    ) THEN
        RAISE EXCEPTION 'You are already in another team room. Leave it first.';
    END IF;

    SELECT s.team, s.slot INTO v_team, v_slot
      FROM public._team_seats(v_m.mode) s
     WHERE NOT EXISTS (SELECT 1 FROM public.team_match_players p
                        WHERE p.match_id = v_m.id AND p.left_at IS NULL AND p.team = s.team AND p.slot = s.slot)
     ORDER BY s.ord LIMIT 1;
    IF v_team IS NULL THEN RAISE EXCEPTION 'Room is full.'; END IF;

    INSERT INTO public.team_match_players (match_id, uid, is_guest, display_name, team, slot)
    VALUES (v_m.id, v_uid, v_anon, v_name, v_team, v_slot);

    PERFORM public._team_reset_lineup(v_m.id); -- lineup changed: everyone must ready again
    RETURN json_build_object('match_id', v_m.id, 'room_code', v_m.room_code);
END;
$$;

REVOKE ALL ON FUNCTION public.team_join_room(TEXT, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.team_join_room(TEXT, TEXT) TO authenticated;

NOTIFY pgrst, 'reload schema';
