-- Migration 023: room lifecycle fix, spectators, Ready restrictions, host drag-and-drop, 10 s / 15 s rounds
--
-- Manual step: run this file in the Supabase SQL Editor BEFORE using the updated client. Idempotent.
--
-- 1. ROOT CAUSE of "You are already in a team room" (2v2 / 1v2 only; 1v1 has no such check):
--    team_create_room / team_join_room refuse a player who has a team_match_players row with left_at IS NULL in a room
--    whose status is waiting / countdown / active. Those rows were only ever cleaned up by _team_maintain(), and
--    _team_maintain() only ran when somebody polled THAT room. A player who closed the tab, pressed Back or went to
--    another page therefore stayed "inside" the abandoned room for good (reproduced against the live database:
--    still blocked 40 s later). The only other cleanup is the 2-minute tidy trigger that fires when ANY other
--    player creates a room, and it ran after the check -> the error looked random and "retrying sometimes helped".
--    FIX (server side, race safe):
--      * _team_release_open(): before a player creates / joins / rematches, their earlier open memberships are resolved
--        under row locks: not-ready lobby seat -> released (starting a new room means leaving the old lobby);
--        stale seat (no heartbeat for 15 s) -> released / forfeited; a ready or live seat with a fresh heartbeat
--        stays protected and the player gets a clear message.
--      * One advisory lock per player + match rows locked in ascending id order -> concurrent requests are serialised and
--        cannot deadlock or leave two memberships.
--      * team_join_room runs _team_maintain() on the target room first, so ghost players of an abandoned room no longer
--        make it look full.
-- 2. Spectators: table match_spectators (max 5 per room, enforced under the room row lock), RPC-only access, listen-only
--    Realtime access for 1v1 (room:<id>) and team (team:<id>) channels.
-- 3. Ready restrictions: a ready player cannot leave, un-ready, request or accept a swap (enforced in the RPCs). Recovery:
--    disconnect (heartbeat) cleanup is unchanged and an "emergency exit" unlocks 30 s after pressing Ready (lobby only;
--    during the countdown the existing Forfeit is the way out).
-- 4. team_host_move(): host-only drag-and-drop (swap with an occupant or move into an empty seat), lobby only,
--    resets Ready for everyone (lineup changed) and cancels pending swap requests.
-- 5. Allowed durations 10 / 15 / 30 / 60 / 90 / 120 s (CHECK constraints + create RPCs); defaults Easy / 30 s.

-------------------------------------------------------------------------------
-- 0. Durations
-------------------------------------------------------------------------------
ALTER TABLE public.matches DROP CONSTRAINT IF EXISTS matches_duration_allowed;
ALTER TABLE public.matches
    ADD CONSTRAINT matches_duration_allowed CHECK (duration_seconds IN (10, 15, 30, 60, 90, 120));
ALTER TABLE public.team_matches DROP CONSTRAINT IF EXISTS team_matches_duration_allowed;
ALTER TABLE public.team_matches
    ADD CONSTRAINT team_matches_duration_allowed CHECK (duration_seconds IN (10, 15, 30, 60, 90, 120));

DROP FUNCTION IF EXISTS public.create_1v1_room_v2(TEXT, TEXT, INT);

CREATE OR REPLACE FUNCTION public.create_1v1_room_v2(
    p_display_name TEXT,
    p_difficulty TEXT DEFAULT 'easy',
    p_duration_seconds INT DEFAULT 30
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

    v_difficulty := lower(COALESCE(p_difficulty, 'easy'));
    IF v_difficulty NOT IN ('easy', 'hard') THEN
        RAISE EXCEPTION 'Invalid difficulty.';
    END IF;

    v_duration := COALESCE(p_duration_seconds, 30);
    IF v_duration NOT IN (10, 15, 30, 60, 90, 120) THEN
        RAISE EXCEPTION 'Invalid duration. Choose 10, 15, 30, 60, 90 or 120 seconds.';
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
-- 1. Spectators: table + helper
-------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.match_spectators (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    match_kind        TEXT NOT NULL CHECK (match_kind IN ('team', '1v1')),
    match_id          UUID NOT NULL,                 -- team_matches.id or matches.id (see match_kind)
    uid               UUID NOT NULL,                 -- auth.uid(); never returned to clients
    display_name      TEXT NOT NULL,
    joined_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    left_at           TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS match_spectators_active_key
    ON public.match_spectators (match_kind, match_id, uid) WHERE left_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_match_spectators_room
    ON public.match_spectators (match_kind, match_id) WHERE left_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_match_spectators_uid
    ON public.match_spectators (uid) WHERE left_at IS NULL;

ALTER TABLE public.match_spectators ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.match_spectators FROM anon, authenticated;
-- Intentionally no policies / grants: access only through the RPCs below.

-- Used by the Realtime policies (listen only). A spectator that stopped heartbeating for 60 s loses access.
CREATE OR REPLACE FUNCTION public.is_match_spectator(p_kind TEXT, p_match_id UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.match_spectators
         WHERE match_kind = p_kind AND match_id = p_match_id AND uid = auth.uid()
           AND left_at IS NULL AND last_heartbeat_at > now() - interval '60 seconds'
    );
$$;
REVOKE ALL ON FUNCTION public.is_match_spectator(TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_match_spectator(TEXT, UUID) TO authenticated;

-- Realtime: spectators may LISTEN (never publish / track presence) on the room channels.
DROP POLICY IF EXISTS "Participants can listen to their match channel" ON realtime.messages;
CREATE POLICY "Participants can listen to their match channel"
ON realtime.messages FOR SELECT
TO authenticated
USING (
    realtime.topic() ~ '^room:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' AND
    extension IN ('presence', 'broadcast') AND
    (public.is_match_participant((substring(realtime.topic() from 6))::uuid)
     OR public.is_match_spectator('1v1', (substring(realtime.topic() from 6))::uuid))
);

DROP POLICY IF EXISTS "Team participants can listen" ON realtime.messages;
CREATE POLICY "Team participants can listen"
ON realtime.messages FOR SELECT
TO authenticated
USING (
    realtime.topic() ~ '^team:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    AND extension IN ('presence', 'broadcast')
    AND (public.is_team_participant((substring(realtime.topic() from 6))::uuid)
         OR public.is_match_spectator('team', (substring(realtime.topic() from 6))::uuid))
);

-------------------------------------------------------------------------------
-- 2. Team helpers: removal, locking, release of stale memberships
-------------------------------------------------------------------------------
-- Lobby removal of one player (caller holds the match row lock): frees the seat, cancels their swaps, un-readies
-- everybody (lineup changed), closes an empty room and keeps exactly one host.
CREATE OR REPLACE FUNCTION public._team_remove_player(p_match_id UUID, p_player_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    UPDATE public.team_match_players SET left_at = now(), is_host = false, ready_at = NULL
     WHERE id = p_player_id AND match_id = p_match_id AND left_at IS NULL;
    PERFORM public._team_cancel_swaps(p_match_id, p_player_id);
    PERFORM public._team_reset_lineup(p_match_id);
    IF NOT EXISTS (SELECT 1 FROM public.team_match_players WHERE match_id = p_match_id AND left_at IS NULL) THEN
        UPDATE public.team_matches SET status = 'cancelled', ended_at = now()
         WHERE id = p_match_id AND status IN ('waiting', 'countdown');
    ELSIF NOT EXISTS (SELECT 1 FROM public.team_match_players WHERE match_id = p_match_id AND left_at IS NULL AND is_host) THEN
        UPDATE public.team_match_players SET is_host = true
         WHERE id = (SELECT id FROM public.team_match_players
                      WHERE match_id = p_match_id AND left_at IS NULL ORDER BY joined_at LIMIT 1);
    END IF;
END;
$$;

-- Ids of the open (waiting / countdown / active) team rooms a player is seated in, ascending.
CREATE OR REPLACE FUNCTION public._team_open_ids(p_uid UUID)
RETURNS UUID[]
LANGUAGE sql STABLE
SET search_path = ''
AS $$
    SELECT COALESCE(array_agg(DISTINCT p.match_id ORDER BY p.match_id), '{}'::uuid[])
      FROM public.team_match_players p
      JOIN public.team_matches m ON m.id = p.match_id
     WHERE p.uid = p_uid AND p.left_at IS NULL AND m.status IN ('waiting', 'countdown', 'active');
$$;

-- Lock match rows in ascending id order (one global order -> concurrent requests cannot deadlock).
CREATE OR REPLACE FUNCTION public._team_lock_matches(p_ids UUID[])
RETURNS VOID
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    PERFORM 1 FROM public.team_matches WHERE id = ANY(p_ids) ORDER BY id FOR UPDATE;
END;
$$;

-- Resolve the caller's earlier open seats so that they can start / join another room. The caller holds the per-player
-- advisory lock and the match row locks. Raises only when a seat is legitimately still in use.
CREATE OR REPLACE FUNCTION public._team_release_open(p_uid UUID, p_keep UUID)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    v_id UUID;
    v_p public.team_match_players%ROWTYPE;
    v_status TEXT;
BEGIN
    FOR v_id IN
        SELECT m.id
          FROM public.team_matches m
         WHERE m.id = ANY (public._team_open_ids(p_uid)) AND m.id IS DISTINCT FROM p_keep
         ORDER BY m.id
    LOOP
        -- the normal rules first: stale players dropped, overdue / abandoned matches closed
        PERFORM public._team_maintain(v_id);
        SELECT status INTO v_status FROM public.team_matches WHERE id = v_id;
        SELECT * INTO v_p FROM public.team_match_players WHERE match_id = v_id AND uid = p_uid AND left_at IS NULL;
        IF v_p.id IS NULL OR v_status NOT IN ('waiting', 'countdown', 'active') THEN CONTINUE; END IF;

        IF v_status = 'waiting' AND v_p.ready_at IS NULL THEN
            -- Starting / joining another room means leaving this lobby.
            PERFORM public._team_remove_player(v_id, v_p.id);
        ELSIF v_status IN ('waiting', 'countdown') AND v_p.last_heartbeat_at < now() - interval '15 seconds' THEN
            PERFORM public._team_remove_player(v_id, v_p.id);
        ELSIF v_status = 'active' AND v_p.last_heartbeat_at < now() - interval '15 seconds'
              AND v_p.forfeited_at IS NULL AND v_p.finished_at IS NULL THEN
            UPDATE public.team_match_players SET forfeited_at = now() WHERE id = v_p.id;
            PERFORM public._team_finalize(v_id, v_p.team, 'forfeit');
        ELSIF v_status = 'active' THEN
            RAISE EXCEPTION 'You are still in a running team match. Finish or forfeit it first.';
        ELSE
            RAISE EXCEPTION 'You are ready in another team room. Wait for that match, or use its emergency exit.';
        END IF;
    END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public._team_remove_player(UUID, UUID)   FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._team_open_ids(UUID)              FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._team_lock_matches(UUID[])        FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public._team_release_open(UUID, UUID)    FROM PUBLIC, anon, authenticated;

-------------------------------------------------------------------------------
-- 3. Team state JSON: + ready_age (seconds) and the spectator count
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._team_state_json(p_match_id UUID, p_uid UUID)
RETURNS JSON
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    v_m public.team_matches%ROWTYPE;
    v_players JSON;
    v_swaps JSON;
    v_me UUID;
BEGIN
    SELECT * INTO v_m FROM public.team_matches WHERE id = p_match_id;
    IF v_m.id IS NULL THEN RETURN NULL; END IF;

    SELECT id INTO v_me FROM public.team_match_players
     WHERE match_id = p_match_id AND uid = p_uid AND left_at IS NULL;

    SELECT COALESCE(json_agg(json_build_object(
               'id', p.id,
               'team', p.team,
               'slot', p.slot,
               'display_name', p.display_name,
               'is_guest', p.is_guest,
               'player_code', pc.code,
               'avatar_style', CASE WHEN p.is_guest THEN NULL ELSE public._avatar_style(u.raw_user_meta_data) END,
               'avatar_seed',  CASE WHEN p.is_guest THEN NULL ELSE public._avatar_seed(u.raw_user_meta_data) END,
               'is_host', p.is_host,
               'ready', p.ready_at IS NOT NULL,
               'ready_age', CASE WHEN p.ready_at IS NULL THEN NULL ELSE floor(EXTRACT(EPOCH FROM (now() - p.ready_at)))::int END,
               'forfeited', p.forfeited_at IS NOT NULL,
               'left_results', p.left_results_at IS NOT NULL,
               'connected', p.last_heartbeat_at > now() - interval '15 seconds',
               'final_wpm', p.final_wpm,
               'final_accuracy', p.final_accuracy,
               'final_progress', p.final_progress,
               'final_score', p.final_score,
               'finished', p.finished_at IS NOT NULL,
               'is_me', p.uid = p_uid
           ) ORDER BY p.team, p.slot), '[]'::json)
      INTO v_players
      FROM public.team_match_players p
      LEFT JOIN public.player_codes pc ON pc.user_id = p.uid AND NOT p.is_guest
      LEFT JOIN auth.users u ON u.id = p.uid
     WHERE p.match_id = p_match_id AND p.left_at IS NULL;

    SELECT COALESCE(json_agg(json_build_object(
               'id', s.id,
               'requester_id', s.requester_player_id,
               'target_id', s.target_player_id,
               'created_at', s.created_at
           )), '[]'::json)
      INTO v_swaps
      FROM public.team_swap_requests s
     WHERE s.match_id = p_match_id AND s.status = 'pending';

    RETURN json_build_object(
        'match', json_build_object(
            'id', v_m.id,
            'room_code', v_m.room_code,
            'mode', v_m.mode,
            'identity_kind', v_m.identity_kind,
            'difficulty', v_m.difficulty,
            'passage_key', v_m.passage_key,
            'text_seed', v_m.text_seed,
            'status', v_m.status,
            'duration_seconds', v_m.duration_seconds,
            'started_at', v_m.started_at,
            'ended_at', v_m.ended_at,
            'winner_team', v_m.winner_team,
            'team_a_score', v_m.team_a_score,
            'team_b_score', v_m.team_b_score,
            'end_reason', v_m.end_reason,
            'rematch_match_id', v_m.rematch_match_id,
            'capacity', (SELECT count(*) FROM public._team_seats(v_m.mode)),
            'spectator_count', (SELECT count(*) FROM public.match_spectators s
                                 WHERE s.match_kind = 'team' AND s.match_id = v_m.id AND s.left_at IS NULL
                                   AND s.last_heartbeat_at > now() - interval '20 seconds')
        ),
        'players', v_players,
        'swaps', v_swaps,
        'me', v_me,
        'server_now', now()
    );
END;
$$;
REVOKE ALL ON FUNCTION public._team_state_json(UUID, UUID) FROM PUBLIC, anon, authenticated;

-------------------------------------------------------------------------------
-- 4. Team create / join (lifecycle-safe) -------------------------------------
-------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.team_create_room(TEXT, TEXT, TEXT, INT);

CREATE OR REPLACE FUNCTION public.team_create_room(
    p_display_name TEXT, p_mode TEXT, p_difficulty TEXT DEFAULT 'easy', p_duration_seconds INT DEFAULT 30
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
    v_duration INT := COALESCE(p_duration_seconds, 30);
    v_code TEXT;
    v_id UUID;
    v_tries INT := 0;
    v_passage TEXT;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
    IF p_mode NOT IN ('2v2', '1v2') THEN RAISE EXCEPTION 'Invalid mode.'; END IF;
    IF p_difficulty NOT IN ('easy', 'hard') THEN RAISE EXCEPTION 'Invalid difficulty.'; END IF;
    IF v_duration NOT IN (10, 15, 30, 60, 90, 120) THEN
        RAISE EXCEPTION 'Invalid duration. Choose 10, 15, 30, 60, 90 or 120 seconds.';
    END IF;
    IF v_name = '' OR length(v_name) > 20 THEN RAISE EXCEPTION 'Display name must be 1-20 characters.'; END IF;

    -- One request per player at a time; then resolve the player's earlier open seats under row locks.
    PERFORM pg_advisory_xact_lock(hashtextextended('team:' || v_uid::text, 0));
    PERFORM public._team_lock_matches(public._team_open_ids(v_uid));
    PERFORM public._team_release_open(v_uid, NULL);
    UPDATE public.match_spectators SET left_at = now() WHERE uid = v_uid AND left_at IS NULL;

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
    v_target UUID;
    v_m public.team_matches%ROWTYPE;
    v_team TEXT;
    v_slot INT;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
    IF p_room_code IS NULL OR p_room_code !~ '^[0-9]{4}$' THEN RAISE EXCEPTION 'Room code must be 4 digits.'; END IF;
    IF v_name = '' OR length(v_name) > 20 THEN RAISE EXCEPTION 'Display name must be 1-20 characters.'; END IF;

    SELECT id INTO v_target FROM public.team_matches
     WHERE room_code = p_room_code AND status IN ('waiting', 'countdown', 'active');
    IF v_target IS NULL THEN RAISE EXCEPTION 'Room not found.'; END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('team:' || v_uid::text, 0));
    PERFORM public._team_lock_matches(array_append(public._team_open_ids(v_uid), v_target));

    -- Drop players of this room whose heartbeat stopped (an abandoned room must not look full).
    PERFORM public._team_maintain(v_target);

    SELECT * INTO v_m FROM public.team_matches
     WHERE id = v_target AND status IN ('waiting', 'countdown', 'active');
    IF v_m.id IS NULL THEN RAISE EXCEPTION 'Room not found.'; END IF;

    -- Reconnect: already seated -> same seat, refresh heartbeat.
    IF EXISTS (SELECT 1 FROM public.team_match_players
                WHERE match_id = v_m.id AND uid = v_uid AND left_at IS NULL) THEN
        UPDATE public.team_match_players SET last_heartbeat_at = now()
         WHERE match_id = v_m.id AND uid = v_uid AND left_at IS NULL;
        RETURN json_build_object('match_id', v_m.id, 'room_code', v_m.room_code);
    END IF;

    IF v_m.status <> 'waiting' THEN RAISE EXCEPTION 'This room has already started.'; END IF;

    -- Earlier open seats of this player (not-ready lobbies are left, stale seats released, live seats protected).
    PERFORM public._team_release_open(v_uid, v_m.id);
    UPDATE public.match_spectators SET left_at = now() WHERE uid = v_uid AND left_at IS NULL;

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

-- Rematch: the existing function becomes the private core; the public wrapper resolves other open seats first.
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                    WHERE n.nspname = 'public' AND p.proname = '_team_rematch_core') THEN
        ALTER FUNCTION public.team_rematch(UUID) RENAME TO _team_rematch_core;
    END IF;
END
$$;
REVOKE ALL ON FUNCTION public._team_rematch_core(UUID) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.team_rematch(p_match_id UUID)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_keep UUID;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
    SELECT rematch_match_id INTO v_keep FROM public.team_matches WHERE id = p_match_id;
    PERFORM pg_advisory_xact_lock(hashtextextended('team:' || v_uid::text, 0));
    PERFORM public._team_lock_matches(array_cat(public._team_open_ids(v_uid), ARRAY[p_match_id]));
    PERFORM public._team_release_open(v_uid, v_keep); -- the rematch room itself is the one seat that stays
    RETURN public._team_rematch_core(p_match_id);
END;
$$;
REVOKE ALL ON FUNCTION public.team_rematch(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.team_rematch(UUID) TO authenticated;

-------------------------------------------------------------------------------
-- 5. Team: Ready restrictions (ready / swap / leave)
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.team_set_ready(p_match_id UUID, p_ready BOOLEAN)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_status TEXT;
    v_p public.team_match_players%ROWTYPE;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
    SELECT status INTO v_status FROM public.team_matches WHERE id = p_match_id FOR UPDATE;
    IF v_status IS NULL THEN RAISE EXCEPTION 'Match not found.'; END IF;
    PERFORM public._team_maintain(p_match_id);
    SELECT status INTO v_status FROM public.team_matches WHERE id = p_match_id;
    IF v_status <> 'waiting' THEN RAISE EXCEPTION 'The match is no longer in the lobby phase.'; END IF;

    SELECT * INTO v_p FROM public.team_match_players
     WHERE match_id = p_match_id AND uid = v_uid AND left_at IS NULL;
    IF v_p.id IS NULL THEN RAISE EXCEPTION 'You are not an active participant in this match.'; END IF;

    IF p_ready THEN
        IF v_p.ready_at IS NULL THEN
            UPDATE public.team_match_players SET ready_at = now() WHERE id = v_p.id;
            -- a ready player takes no part in swaps: withdraw requests involving them
            PERFORM public._team_cancel_swaps(p_match_id, v_p.id);
        END IF;
        PERFORM public._team_try_start(p_match_id);
    ELSIF v_p.ready_at IS NOT NULL THEN
        RAISE EXCEPTION 'You are ready. Ready cannot be withdrawn; if something is wrong use the emergency exit.';
    END IF;
    RETURN public._team_state_json(p_match_id, v_uid);
END;
$$;

CREATE OR REPLACE FUNCTION public.team_request_swap(p_match_id UUID, p_target_player_id UUID)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_status TEXT;
    v_me public.team_match_players%ROWTYPE;
    v_tg public.team_match_players%ROWTYPE;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
    SELECT status INTO v_status FROM public.team_matches WHERE id = p_match_id FOR UPDATE;
    IF v_status IS NULL THEN RAISE EXCEPTION 'Match not found.'; END IF;
    PERFORM public._team_maintain(p_match_id);
    SELECT status INTO v_status FROM public.team_matches WHERE id = p_match_id;
    IF v_status <> 'waiting' THEN RAISE EXCEPTION 'Swaps are only possible in the lobby.'; END IF;

    SELECT * INTO v_me FROM public.team_match_players
     WHERE match_id = p_match_id AND uid = v_uid AND left_at IS NULL;
    IF v_me.id IS NULL THEN RAISE EXCEPTION 'You are not an active participant in this match.'; END IF;
    IF v_me.ready_at IS NOT NULL THEN RAISE EXCEPTION 'You are ready, so you cannot request a swap.'; END IF;

    SELECT * INTO v_tg FROM public.team_match_players
     WHERE id = p_target_player_id AND match_id = p_match_id AND left_at IS NULL;
    IF v_tg.id IS NULL THEN RAISE EXCEPTION 'That player is no longer in the room.'; END IF;
    IF v_tg.id = v_me.id THEN RAISE EXCEPTION 'You cannot swap with yourself.'; END IF;
    IF v_tg.team = v_me.team THEN RAISE EXCEPTION 'Choose a player on the other team.'; END IF;
    IF v_tg.ready_at IS NOT NULL THEN RAISE EXCEPTION 'That player is ready and cannot swap.'; END IF;

    IF EXISTS (SELECT 1 FROM public.team_swap_requests
                WHERE match_id = p_match_id AND status = 'pending'
                  AND (requester_player_id IN (v_me.id, v_tg.id) OR target_player_id IN (v_me.id, v_tg.id))) THEN
        RAISE EXCEPTION 'A swap involving one of these players is already pending.';
    END IF;

    INSERT INTO public.team_swap_requests (match_id, requester_player_id, target_player_id)
    VALUES (p_match_id, v_me.id, v_tg.id);

    RETURN public._team_state_json(p_match_id, v_uid);
END;
$$;

CREATE OR REPLACE FUNCTION public.team_respond_swap(p_request_id UUID, p_accept BOOLEAN)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_req public.team_swap_requests%ROWTYPE;
    v_status TEXT;
    v_rq public.team_match_players%ROWTYPE;
    v_tg public.team_match_players%ROWTYPE;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;

    SELECT * INTO v_req FROM public.team_swap_requests WHERE id = p_request_id;
    IF v_req.id IS NULL THEN RAISE EXCEPTION 'Swap request not found.'; END IF;

    SELECT status INTO v_status FROM public.team_matches WHERE id = v_req.match_id FOR UPDATE;
    -- re-read under the lock
    SELECT * INTO v_req FROM public.team_swap_requests WHERE id = p_request_id;
    IF v_req.status <> 'pending' THEN
        RETURN public._team_state_json(v_req.match_id, v_uid); -- idempotent
    END IF;

    SELECT * INTO v_tg FROM public.team_match_players WHERE id = v_req.target_player_id;
    IF v_tg.uid <> v_uid OR v_tg.left_at IS NOT NULL THEN
        RAISE EXCEPTION 'Only the requested player can respond to this swap.';
    END IF;

    IF NOT p_accept THEN
        UPDATE public.team_swap_requests SET status = 'declined', responded_at = now() WHERE id = v_req.id;
        PERFORM public._team_try_start(v_req.match_id);
        RETURN public._team_state_json(v_req.match_id, v_uid);
    END IF;

    IF v_status <> 'waiting' THEN
        UPDATE public.team_swap_requests SET status = 'cancelled', responded_at = now() WHERE id = v_req.id;
        RAISE EXCEPTION 'The lobby is no longer open for swaps.';
    END IF;

    IF v_tg.ready_at IS NOT NULL THEN
        RAISE EXCEPTION 'You are ready, so you cannot accept a swap.';
    END IF;

    SELECT * INTO v_rq FROM public.team_match_players WHERE id = v_req.requester_player_id;
    IF v_rq.left_at IS NOT NULL OR v_rq.team = v_tg.team THEN
        UPDATE public.team_swap_requests SET status = 'cancelled', responded_at = now() WHERE id = v_req.id;
        RAISE EXCEPTION 'This swap is no longer valid.';
    END IF;
    IF v_rq.ready_at IS NOT NULL THEN
        UPDATE public.team_swap_requests SET status = 'cancelled', responded_at = now() WHERE id = v_req.id;
        RAISE EXCEPTION 'The requesting player is ready; the swap was cancelled.';
    END IF;

    -- Atomic exchange of seats (slot 0 is a transient parking value for the unique index).
    UPDATE public.team_match_players SET slot = 0 WHERE id = v_rq.id;
    UPDATE public.team_match_players SET team = v_rq.team, slot = v_rq.slot, ready_at = NULL WHERE id = v_tg.id;
    UPDATE public.team_match_players SET team = v_tg.team, slot = v_tg.slot, ready_at = NULL WHERE id = v_rq.id;

    UPDATE public.team_swap_requests SET status = 'accepted', responded_at = now() WHERE id = v_req.id;
    RETURN public._team_state_json(v_req.match_id, v_uid);
END;
$$;

DROP FUNCTION IF EXISTS public.team_leave(UUID);

CREATE OR REPLACE FUNCTION public.team_leave(p_match_id UUID, p_emergency BOOLEAN DEFAULT false)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_m public.team_matches%ROWTYPE;
    v_p public.team_match_players%ROWTYPE;
    v_age NUMERIC;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
    SELECT * INTO v_m FROM public.team_matches WHERE id = p_match_id FOR UPDATE;
    IF v_m.id IS NULL THEN RAISE EXCEPTION 'Match not found.'; END IF;
    SELECT * INTO v_p FROM public.team_match_players
     WHERE match_id = p_match_id AND uid = v_uid AND left_at IS NULL;
    IF v_p.id IS NULL THEN RETURN NULL; END IF; -- already gone

    PERFORM public._team_maintain(p_match_id);
    SELECT * INTO v_m FROM public.team_matches WHERE id = p_match_id;
    SELECT * INTO v_p FROM public.team_match_players WHERE id = v_p.id;
    IF v_p.left_at IS NOT NULL THEN RETURN NULL; END IF; -- removed by maintenance (stale)

    IF v_m.status IN ('waiting', 'countdown') THEN
        IF v_p.ready_at IS NOT NULL THEN
            IF v_m.status = 'countdown' THEN
                RAISE EXCEPTION 'The countdown has started. Use Forfeit to leave.';
            END IF;
            IF NOT COALESCE(p_emergency, false) THEN
                RAISE EXCEPTION 'You are ready, so you cannot leave the room. If something is wrong use the emergency exit.';
            END IF;
            v_age := EXTRACT(EPOCH FROM (now() - v_p.ready_at));
            IF v_age < 30 THEN
                RAISE EXCEPTION 'The emergency exit unlocks 30 seconds after you press Ready.';
            END IF;
        END IF;
        PERFORM public._team_remove_player(p_match_id, v_p.id);
    ELSIF v_m.status = 'active' THEN
        IF v_p.forfeited_at IS NULL THEN
            UPDATE public.team_match_players SET forfeited_at = now() WHERE id = v_p.id;
            PERFORM public._team_finalize(p_match_id, v_p.team, 'forfeit');
        END IF;
    ELSE
        UPDATE public.team_match_players SET left_results_at = COALESCE(left_results_at, now()) WHERE id = v_p.id;
        -- also leave a rematch lobby that has not started yet
        IF v_m.rematch_match_id IS NOT NULL THEN
            PERFORM 1 FROM public.team_matches WHERE id = v_m.rematch_match_id FOR UPDATE;
            UPDATE public.team_match_players SET left_at = now(), is_host = false, ready_at = NULL
             WHERE match_id = v_m.rematch_match_id AND uid = v_uid AND left_at IS NULL
               AND EXISTS (SELECT 1 FROM public.team_matches r
                            WHERE r.id = v_m.rematch_match_id AND r.status IN ('waiting', 'countdown'));
            PERFORM public._team_reset_lineup(v_m.rematch_match_id);
        END IF;
    END IF;
    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.team_leave(UUID, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.team_leave(UUID, BOOLEAN) TO authenticated;

REVOKE ALL ON FUNCTION public.team_set_ready(UUID, BOOLEAN)    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.team_set_ready(UUID, BOOLEAN) TO authenticated;
REVOKE ALL ON FUNCTION public.team_request_swap(UUID, UUID)    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.team_request_swap(UUID, UUID) TO authenticated;
REVOKE ALL ON FUNCTION public.team_respond_swap(UUID, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.team_respond_swap(UUID, BOOLEAN) TO authenticated;

-------------------------------------------------------------------------------
-- 6. Host drag-and-drop
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.team_host_move(
    p_match_id UUID, p_player_id UUID, p_team TEXT, p_slot INT
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_m public.team_matches%ROWTYPE;
    v_host public.team_match_players%ROWTYPE;
    v_x public.team_match_players%ROWTYPE;
    v_y public.team_match_players%ROWTYPE;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
    SELECT * INTO v_m FROM public.team_matches WHERE id = p_match_id FOR UPDATE;
    IF v_m.id IS NULL THEN RAISE EXCEPTION 'Match not found.'; END IF;
    PERFORM public._team_maintain(p_match_id);
    SELECT * INTO v_m FROM public.team_matches WHERE id = p_match_id;

    SELECT * INTO v_host FROM public.team_match_players
     WHERE match_id = p_match_id AND uid = v_uid AND left_at IS NULL;
    IF v_host.id IS NULL OR NOT v_host.is_host THEN
        RAISE EXCEPTION 'Only the host can move players.';
    END IF;
    IF v_m.status <> 'waiting' THEN
        RAISE EXCEPTION 'Players can only be moved in the lobby, before the countdown starts.';
    END IF;

    SELECT * INTO v_x FROM public.team_match_players
     WHERE id = p_player_id AND match_id = p_match_id AND left_at IS NULL;
    IF v_x.id IS NULL THEN RAISE EXCEPTION 'That player is no longer in the room.'; END IF;

    IF p_team IS NULL OR p_slot IS NULL
       OR NOT EXISTS (SELECT 1 FROM public._team_seats(v_m.mode) s WHERE s.team = p_team AND s.slot = p_slot) THEN
        RAISE EXCEPTION 'That position does not exist in this room.';
    END IF;

    IF v_x.team = p_team AND v_x.slot = p_slot THEN
        RETURN public._team_state_json(p_match_id, v_uid); -- dropped on its own seat
    END IF;

    SELECT * INTO v_y FROM public.team_match_players
     WHERE match_id = p_match_id AND left_at IS NULL AND team = p_team AND slot = p_slot;

    IF v_y.id IS NOT NULL THEN
        -- occupied: exchange the two seats (slot 0 parks one player for the unique seat index)
        UPDATE public.team_match_players SET slot = 0 WHERE id = v_x.id;
        UPDATE public.team_match_players SET team = v_x.team, slot = v_x.slot WHERE id = v_y.id;
        UPDATE public.team_match_players SET team = v_y.team, slot = v_y.slot WHERE id = v_x.id;
    ELSE
        UPDATE public.team_match_players SET team = p_team, slot = p_slot WHERE id = v_x.id;
    END IF;

    -- The lineup changed: pending swaps are void and nobody's old Ready may start the match.
    PERFORM public._team_cancel_swaps(p_match_id, NULL);
    PERFORM public._team_reset_lineup(p_match_id);
    RETURN public._team_state_json(p_match_id, v_uid);
END;
$$;
REVOKE ALL ON FUNCTION public.team_host_move(UUID, UUID, TEXT, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.team_host_move(UUID, UUID, TEXT, INT) TO authenticated;

-------------------------------------------------------------------------------
-- 7. 1v1: Ready restrictions
-------------------------------------------------------------------------------
-- Ready cannot be withdrawn (the rest is migration 018's function).
CREATE OR REPLACE FUNCTION public.set_player_ready(p_match_id UUID, p_is_ready BOOLEAN)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID;
    v_player_id UUID;
    v_was_ready TIMESTAMPTZ;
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

    SELECT id, ready_at INTO v_player_id, v_was_ready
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

    IF NOT p_is_ready AND v_was_ready IS NOT NULL THEN
        RAISE EXCEPTION 'You are ready. Ready cannot be withdrawn; if something is wrong use the emergency exit.';
    END IF;

    UPDATE public.match_players
    SET ready_at = CASE WHEN p_is_ready THEN COALESCE(ready_at, now()) ELSE NULL END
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
REVOKE ALL ON FUNCTION public.set_player_ready(UUID, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_player_ready(UUID, BOOLEAN) TO authenticated;

DROP FUNCTION IF EXISTS public.leave_1v1_room(UUID);

CREATE OR REPLACE FUNCTION public.leave_1v1_room(p_match_id UUID, p_emergency BOOLEAN DEFAULT false)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID;
    v_player_id UUID;
    v_is_host BOOLEAN;
    v_ready_at TIMESTAMPTZ;
    v_match_status TEXT;
BEGIN
    v_uid := auth.uid();
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Not authenticated';
    END IF;

    -- Lock the match row first
    SELECT status INTO v_match_status FROM public.matches WHERE id = p_match_id FOR UPDATE;

    SELECT id, is_host, ready_at INTO v_player_id, v_is_host, v_ready_at
    FROM public.match_players
    WHERE match_id = p_match_id
      AND (user_id = v_uid OR guest_id = v_uid)
      AND left_at IS NULL
    FOR UPDATE;

    IF v_player_id IS NULL THEN
        RETURN;
    END IF;

    -- Ready restriction (lobby only: a running match is left through Forfeit, a finished one through Results).
    IF v_match_status IN ('waiting', 'ready', 'countdown') AND v_ready_at IS NOT NULL THEN
        IF v_match_status = 'countdown' THEN
            RAISE EXCEPTION 'The countdown has started. Use Forfeit to leave.';
        END IF;
        IF NOT COALESCE(p_emergency, false) THEN
            RAISE EXCEPTION 'You are ready, so you cannot leave the room. If something is wrong use the emergency exit.';
        END IF;
        IF EXTRACT(EPOCH FROM (now() - v_ready_at)) < 30 THEN
            RAISE EXCEPTION 'The emergency exit unlocks 30 seconds after you press Ready.';
        END IF;
    END IF;

    -- Mark as left
    UPDATE public.match_players
    SET left_at = now(), ready_at = NULL
    WHERE id = v_player_id;

    -- Apply room state changes based on who left
    IF v_is_host THEN
        UPDATE public.matches
        SET status = 'cancelled'
        WHERE id = p_match_id AND status IN ('waiting', 'ready', 'countdown');
    ELSE
        UPDATE public.matches
        SET status = 'waiting', started_at = NULL
        WHERE id = p_match_id AND status IN ('ready', 'countdown');
    END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.leave_1v1_room(UUID, BOOLEAN) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.leave_1v1_room(UUID, BOOLEAN) TO authenticated;

-------------------------------------------------------------------------------
-- 8. Spectator RPCs
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.spectate_join(p_kind TEXT, p_room_code TEXT, p_display_name TEXT)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_name TEXT := trim(COALESCE(p_display_name, ''));
    v_match UUID;
    v_count INT;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
    IF p_kind NOT IN ('team', '1v1') THEN RAISE EXCEPTION 'Invalid room type.'; END IF;
    IF p_room_code IS NULL OR p_room_code !~ '^[0-9]{4}$' THEN RAISE EXCEPTION 'Room code must be 4 digits.'; END IF;
    IF v_name = '' THEN v_name := 'Spectator'; END IF;
    IF length(v_name) > 20 THEN v_name := left(v_name, 20); END IF;

    PERFORM pg_advisory_xact_lock(hashtextextended('spectate:' || v_uid::text, 0));

    IF p_kind = 'team' THEN
        SELECT id INTO v_match FROM public.team_matches
         WHERE room_code = p_room_code AND status IN ('waiting', 'countdown', 'active');
    ELSE
        SELECT id INTO v_match FROM public.matches
         WHERE room_code = p_room_code AND status IN ('waiting', 'ready', 'countdown', 'active');
    END IF;
    IF v_match IS NULL THEN RAISE EXCEPTION 'Room not found.'; END IF;

    -- The room row lock serialises concurrent spectators: the capacity check below cannot be raced.
    IF p_kind = 'team' THEN
        PERFORM 1 FROM public.team_matches WHERE id = v_match FOR UPDATE;
    ELSE
        PERFORM 1 FROM public.matches WHERE id = v_match FOR UPDATE;
    END IF;

    IF p_kind = 'team' THEN
        IF EXISTS (SELECT 1 FROM public.team_match_players WHERE match_id = v_match AND uid = v_uid AND left_at IS NULL) THEN
            RAISE EXCEPTION 'You are playing in this room.';
        END IF;
    ELSE
        IF EXISTS (SELECT 1 FROM public.match_players WHERE match_id = v_match
                    AND (user_id = v_uid OR guest_id = v_uid) AND left_at IS NULL) THEN
            RAISE EXCEPTION 'You are playing in this room.';
        END IF;
    END IF;

    -- Reconnect / refresh: same spectator seat.
    IF EXISTS (SELECT 1 FROM public.match_spectators
                WHERE match_kind = p_kind AND match_id = v_match AND uid = v_uid AND left_at IS NULL) THEN
        UPDATE public.match_spectators SET last_heartbeat_at = now()
         WHERE match_kind = p_kind AND match_id = v_match AND uid = v_uid AND left_at IS NULL;
        RETURN json_build_object('match_id', v_match, 'kind', p_kind, 'room_code', p_room_code);
    END IF;

    -- Watching one room at a time.
    UPDATE public.match_spectators SET left_at = now() WHERE uid = v_uid AND left_at IS NULL;
    -- Spectators that stopped heartbeating free their place.
    UPDATE public.match_spectators SET left_at = now()
     WHERE match_kind = p_kind AND match_id = v_match AND left_at IS NULL
       AND last_heartbeat_at < now() - interval '20 seconds';

    SELECT count(*) INTO v_count FROM public.match_spectators
     WHERE match_kind = p_kind AND match_id = v_match AND left_at IS NULL;
    IF v_count >= 5 THEN RAISE EXCEPTION 'This room already has 5 spectators.'; END IF;

    INSERT INTO public.match_spectators (match_kind, match_id, uid, display_name)
    VALUES (p_kind, v_match, v_uid, v_name);

    RETURN json_build_object('match_id', v_match, 'kind', p_kind, 'room_code', p_room_code);
END;
$$;

CREATE OR REPLACE FUNCTION public.spectate_heartbeat(p_kind TEXT, p_match_id UUID)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
    UPDATE public.match_spectators SET last_heartbeat_at = now()
     WHERE match_kind = p_kind AND match_id = p_match_id AND uid = auth.uid() AND left_at IS NULL;
$$;

CREATE OR REPLACE FUNCTION public.spectate_leave(p_kind TEXT, p_match_id UUID)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
    UPDATE public.match_spectators SET left_at = now()
     WHERE match_kind = p_kind AND match_id = p_match_id AND uid = auth.uid() AND left_at IS NULL;
$$;

-- Read-only view of a room for an active spectator. Never returns auth UUIDs of players except the 1v1 broadcast id
-- (the same id the opponent already sees in a 1v1 room), and nothing a participant-only RPC would accept.
CREATE OR REPLACE FUNCTION public.spectate_get_state(p_kind TEXT, p_match_id UUID)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_count INT;
    v_json JSON;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
    IF p_kind NOT IN ('team', '1v1') THEN RAISE EXCEPTION 'Invalid room type.'; END IF;

    UPDATE public.match_spectators SET last_heartbeat_at = now()
     WHERE match_kind = p_kind AND match_id = p_match_id AND uid = v_uid AND left_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'You are not spectating this room.'; END IF;

    SELECT count(*) INTO v_count FROM public.match_spectators
     WHERE match_kind = p_kind AND match_id = p_match_id AND left_at IS NULL
       AND last_heartbeat_at > now() - interval '20 seconds';

    IF p_kind = 'team' THEN
        PERFORM 1 FROM public.team_matches WHERE id = p_match_id FOR UPDATE;
        PERFORM public._team_maintain(p_match_id); -- also advances countdown -> active when only spectators poll
        v_json := public._team_state_json(p_match_id, '00000000-0000-0000-0000-000000000000'::uuid);
        IF v_json IS NULL THEN RAISE EXCEPTION 'Room not found.'; END IF;
        RETURN (v_json::jsonb || jsonb_build_object('is_spectator', true, 'spectator_count', v_count))::json;
    END IF;

    SELECT json_build_object(
        'is_spectator', true,
        'spectator_count', v_count,
        'server_now', now(),
        'match', json_build_object(
            'id', m.id, 'room_code', m.room_code, 'mode', '1v1', 'status', m.status,
            'difficulty', m.difficulty, 'duration_seconds', m.duration_seconds,
            'passage_key', m.passage_key, 'text_seed', m.text_seed,
            'started_at', m.started_at, 'ended_at', m.ended_at, 'winner_player_id', m.winner_player_id),
        'players', COALESCE((
            SELECT json_agg(json_build_object(
                       'id', p.id,
                       'slot', p.player_slot,
                       'display_name', p.display_name,
                       'is_guest', p.user_id IS NULL,
                       'live_id', COALESCE(p.user_id, p.guest_id),
                       'avatar_style', CASE WHEN p.user_id IS NULL THEN NULL ELSE public._avatar_style(u.raw_user_meta_data) END,
                       'avatar_seed',  CASE WHEN p.user_id IS NULL THEN NULL ELSE public._avatar_seed(u.raw_user_meta_data) END,
                       'is_host', p.is_host,
                       'ready', p.ready_at IS NOT NULL,
                       'forfeited', p.forfeited_at IS NOT NULL,
                       'connected', p.last_heartbeat_at > now() - interval '15 seconds',
                       'final_wpm', p.final_wpm,
                       'final_accuracy', p.final_accuracy,
                       'final_progress', p.final_progress,
                       'final_score', CASE WHEN p.final_wpm IS NULL OR p.final_accuracy IS NULL THEN NULL
                                           ELSE ROUND((p.final_wpm * (p.final_accuracy / 100.0))::NUMERIC, 2) END,
                       'finished', p.finished_at IS NOT NULL
                   ) ORDER BY p.player_slot)
              FROM public.match_players p
              LEFT JOIN auth.users u ON u.id = p.user_id
             WHERE p.match_id = m.id AND p.left_at IS NULL), '[]'::json))
      INTO v_json
      FROM public.matches m WHERE m.id = p_match_id;
    IF v_json IS NULL THEN RAISE EXCEPTION 'Room not found.'; END IF;
    RETURN v_json;
END;
$$;

REVOKE ALL ON FUNCTION public.spectate_join(TEXT, TEXT, TEXT)   FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.spectate_join(TEXT, TEXT, TEXT) TO authenticated;
REVOKE ALL ON FUNCTION public.spectate_heartbeat(TEXT, UUID)    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.spectate_heartbeat(TEXT, UUID) TO authenticated;
REVOKE ALL ON FUNCTION public.spectate_leave(TEXT, UUID)        FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.spectate_leave(TEXT, UUID)     TO authenticated;
REVOKE ALL ON FUNCTION public.spectate_get_state(TEXT, UUID)    FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.spectate_get_state(TEXT, UUID) TO authenticated;

NOTIFY pgrst, 'reload schema';
