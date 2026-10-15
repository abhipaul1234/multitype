-- 20260907000016_team_battles.sql
-- 2v2 and 1v2 team battles.
--
-- DESIGN
--   * Fully separate from the 1v1 tables/RPCs (matches, match_players, set_player_ready, ...):
--     no existing 1v1 function, table, policy or grant is modified, so 1v1 behaviour is untouched.
--     (The 1v1 schema is hard-wired to two seats: mode CHECK ('1v1'), player_slot IN (1,2),
--      ready_count = 2, one winner row. Team modes need teams, 3-4 seats, swaps and team scores.)
--   * Reused concepts: server-authoritative countdown/start time, Final Score = WPM x (Accuracy/100)
--     rounded to 2 decimals, Easy (text_seed) / Hard (passage_key) shared text, heartbeats,
--     lazy cleanup, results exit, idempotent finalisation, private Realtime channels.
--   * No direct table access: RLS is enabled with NO policies and no grants; every read and write
--     goes through the SECURITY DEFINER RPCs below (search_path = '', everything schema-qualified).
--   * Identity: auth.uid() for both registered users and anonymous guests. A room is either
--     all-registered or all-guest (decided by the host); mixed rooms are rejected.
--
-- POLICIES (documented decisions)
--   * Seats: 2v2 = A1, A2, B1, B2.  1v2 = A1 (solo), B1, B2.  Fill order A1, B1, A2, B2.
--   * Lineup changes (join, leave, accepted swap) clear readiness of the affected players
--     (join/leave: everyone) and send a counting-down room back to 'waiting'.
--   * Swaps: a pending swap involves exactly two players on opposite teams; a player can be in at
--     most one pending swap; swaps only while 'waiting'; pending swaps expire after 60 s, and are
--     cancelled when either player leaves.
--   * Disconnect: lobby = removed after 20 s without heartbeat. Match = after 30 s without
--     heartbeat the player is treated as a forfeit and THEIR TEAM FORFEITS (opposing team wins).
--     A player who reconnects inside the window keeps the same seat (no duplicate row).
--   * Missing results 20 s after the 60 s round ends are scored 0 and the match is finalised.
--   * Points: team modes award NO points (no ledger writes). Ordinary-win rewards are still an
--     undefined product decision and point-farming prevention is pending, so nothing irreversible
--     is created. The finalizer is the single place to add a reward later (idempotent by match).
--   * Rematch: the first original participant who asks creates ONE new waiting room (same mode,
--     difficulty, fresh text, same seats); other original participants join that room with the
--     same RPC. Players who left the Results screen are not eligible. Everyone must ready up again.

-------------------------------------------------------------------------------
-- 1. Tables
-------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.team_matches (
    id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    room_code          TEXT NOT NULL CHECK (room_code ~ '^[0-9]{4}$'),
    mode               TEXT NOT NULL CHECK (mode IN ('2v2', '1v2')),
    identity_kind      TEXT NOT NULL CHECK (identity_kind IN ('registered', 'guest')),
    difficulty         TEXT NOT NULL DEFAULT 'hard' CHECK (difficulty IN ('easy', 'hard')),
    passage_key        TEXT,
    text_seed          INT,
    status             TEXT NOT NULL DEFAULT 'waiting'
                       CHECK (status IN ('waiting', 'countdown', 'active', 'completed', 'cancelled')),
    duration_seconds   INT NOT NULL DEFAULT 60 CHECK (duration_seconds > 0),
    previous_match_id  UUID REFERENCES public.team_matches(id) ON DELETE SET NULL,
    rematch_match_id   UUID REFERENCES public.team_matches(id) ON DELETE SET NULL,
    created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    started_at         TIMESTAMPTZ,
    ended_at           TIMESTAMPTZ,
    winner_team        TEXT CHECK (winner_team IN ('A', 'B', 'draw')),
    team_a_score       NUMERIC,
    team_b_score       NUMERIC,
    end_reason         TEXT CHECK (end_reason IN ('completed', 'forfeit', 'timeout'))
);

CREATE UNIQUE INDEX IF NOT EXISTS team_matches_active_code_key
    ON public.team_matches (room_code) WHERE status IN ('waiting', 'countdown', 'active');
CREATE UNIQUE INDEX IF NOT EXISTS team_matches_rematch_key
    ON public.team_matches (rematch_match_id) WHERE rematch_match_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS public.team_match_players (
    id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    match_id          UUID NOT NULL REFERENCES public.team_matches(id) ON DELETE CASCADE,
    uid               UUID NOT NULL,                       -- auth.uid(); never returned to clients
    is_guest          BOOLEAN NOT NULL,
    display_name      TEXT NOT NULL,
    team              TEXT NOT NULL CHECK (team IN ('A', 'B')),
    slot              INT NOT NULL CHECK (slot BETWEEN 0 AND 2),   -- 0 only transiently during a swap
    is_host           BOOLEAN NOT NULL DEFAULT false,
    ready_at          TIMESTAMPTZ,
    joined_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
    left_at           TIMESTAMPTZ,
    last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    forfeited_at      TIMESTAMPTZ,
    final_wpm         NUMERIC CHECK (final_wpm >= 0),
    final_accuracy    NUMERIC CHECK (final_accuracy >= 0 AND final_accuracy <= 100),
    final_progress    NUMERIC CHECK (final_progress >= 0),
    final_score       NUMERIC,
    finished_at       TIMESTAMPTZ,
    left_results_at   TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS team_players_active_uid_key
    ON public.team_match_players (match_id, uid) WHERE left_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS team_players_active_seat_key
    ON public.team_match_players (match_id, team, slot) WHERE left_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS team_players_host_key
    ON public.team_match_players (match_id) WHERE is_host AND left_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_team_players_match ON public.team_match_players (match_id);
CREATE INDEX IF NOT EXISTS idx_team_players_uid ON public.team_match_players (uid);

CREATE TABLE IF NOT EXISTS public.team_swap_requests (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    match_id            UUID NOT NULL REFERENCES public.team_matches(id) ON DELETE CASCADE,
    requester_player_id UUID NOT NULL REFERENCES public.team_match_players(id) ON DELETE CASCADE,
    target_player_id    UUID NOT NULL REFERENCES public.team_match_players(id) ON DELETE CASCADE,
    status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'accepted', 'declined', 'cancelled', 'expired')),
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    responded_at        TIMESTAMPTZ,
    CONSTRAINT team_swap_not_self CHECK (requester_player_id <> target_player_id)
);
-- A player may be requester of at most one pending swap, and target of at most one.
CREATE UNIQUE INDEX IF NOT EXISTS team_swap_pending_requester_key
    ON public.team_swap_requests (requester_player_id) WHERE status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS team_swap_pending_target_key
    ON public.team_swap_requests (target_player_id) WHERE status = 'pending';

ALTER TABLE public.team_matches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_match_players ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.team_swap_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.team_matches FROM anon, authenticated;
REVOKE ALL ON public.team_match_players FROM anon, authenticated;
REVOKE ALL ON public.team_swap_requests FROM anon, authenticated;
-- Intentionally no policies / grants: access only through the RPCs.

-------------------------------------------------------------------------------
-- 2. Internal helpers (not callable by clients)
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public._team_seats(p_mode TEXT)
RETURNS TABLE (team TEXT, slot INT, ord INT)
LANGUAGE sql IMMUTABLE
SET search_path = ''
AS $$
    SELECT v.team, v.slot, v.ord
      FROM (VALUES ('A', 1, 1), ('B', 1, 2), ('A', 2, 3), ('B', 2, 4)) AS v(team, slot, ord)
     WHERE p_mode = '2v2' OR (p_mode = '1v2' AND NOT (v.team = 'A' AND v.slot = 2));
$$;

CREATE OR REPLACE FUNCTION public.is_team_participant(p_match_id UUID)
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.team_match_players
         WHERE match_id = p_match_id AND uid = auth.uid() AND left_at IS NULL
    );
$$;

-- Cancel pending swaps in a match (optionally only those involving one player).
CREATE OR REPLACE FUNCTION public._team_cancel_swaps(p_match_id UUID, p_player_id UUID)
RETURNS VOID
LANGUAGE sql
SET search_path = ''
AS $$
    UPDATE public.team_swap_requests
       SET status = 'cancelled', responded_at = now()
     WHERE match_id = p_match_id AND status = 'pending'
       AND (p_player_id IS NULL OR requester_player_id = p_player_id OR target_player_id = p_player_id);
$$;

-- A lineup changed: nobody's old readiness may start the match; a countdown is aborted.
CREATE OR REPLACE FUNCTION public._team_reset_lineup(p_match_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
    UPDATE public.team_match_players SET ready_at = NULL
     WHERE match_id = p_match_id AND left_at IS NULL;
    UPDATE public.team_matches SET status = 'waiting', started_at = NULL
     WHERE id = p_match_id AND status = 'countdown';
END;
$$;

-- Start the countdown when the roster is full, everyone is ready and no swap is pending.
CREATE OR REPLACE FUNCTION public._team_try_start(p_match_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    v_mode TEXT;
    v_status TEXT;
    v_cap INT;
    v_players INT;
    v_ready INT;
    v_a INT;
    v_b INT;
    v_a_cap INT;
    v_b_cap INT;
BEGIN
    SELECT mode, status INTO v_mode, v_status FROM public.team_matches WHERE id = p_match_id;
    IF v_status IS DISTINCT FROM 'waiting' THEN RETURN; END IF;

    SELECT count(*) INTO v_cap FROM public._team_seats(v_mode);
    SELECT count(*) FILTER (WHERE team = 'A'), count(*) FILTER (WHERE team = 'B'),
           count(*), count(ready_at)
      INTO v_a, v_b, v_players, v_ready
      FROM public.team_match_players WHERE match_id = p_match_id AND left_at IS NULL;
    SELECT count(*) FILTER (WHERE team = 'A'), count(*) FILTER (WHERE team = 'B')
      INTO v_a_cap, v_b_cap FROM public._team_seats(v_mode);

    IF v_players = v_cap AND v_ready = v_cap AND v_a = v_a_cap AND v_b = v_b_cap
       AND NOT EXISTS (SELECT 1 FROM public.team_swap_requests
                        WHERE match_id = p_match_id AND status = 'pending') THEN
        UPDATE public.team_matches
           SET status = 'countdown', started_at = now() + interval '5 seconds'
         WHERE id = p_match_id AND status = 'waiting';
    END IF;
END;
$$;

-- Single place that decides and persists the result. Caller holds the match row lock.
-- p_forfeit_team: the team that forfeited ('A' / 'B') or NULL for a normal finish.
CREATE OR REPLACE FUNCTION public._team_finalize(p_match_id UUID, p_forfeit_team TEXT, p_reason TEXT)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    v_status TEXT;
    v_a NUMERIC;
    v_b NUMERIC;
    v_winner TEXT;
BEGIN
    SELECT status INTO v_status FROM public.team_matches WHERE id = p_match_id;
    IF v_status NOT IN ('countdown', 'active') THEN RETURN; END IF; -- idempotent

    -- Individual scores from validated, server-accepted results (same rule as 1v1).
    UPDATE public.team_match_players
       SET final_score = ROUND((final_wpm * (final_accuracy / 100.0))::NUMERIC, 2)
     WHERE match_id = p_match_id AND left_at IS NULL
       AND final_wpm IS NOT NULL AND final_accuracy IS NOT NULL;

    SELECT COALESCE(ROUND(AVG(COALESCE(final_score, 0)), 2), 0) INTO v_a
      FROM public.team_match_players WHERE match_id = p_match_id AND left_at IS NULL AND team = 'A';
    SELECT COALESCE(ROUND(AVG(COALESCE(final_score, 0)), 2), 0) INTO v_b
      FROM public.team_match_players WHERE match_id = p_match_id AND left_at IS NULL AND team = 'B';

    IF p_forfeit_team = 'A' THEN v_winner := 'B';
    ELSIF p_forfeit_team = 'B' THEN v_winner := 'A';
    ELSIF v_a > v_b THEN v_winner := 'A';
    ELSIF v_b > v_a THEN v_winner := 'B';
    ELSE v_winner := 'draw';
    END IF;

    UPDATE public.team_matches
       SET status = 'completed', ended_at = now(), winner_team = v_winner,
           team_a_score = v_a, team_b_score = v_b, end_reason = p_reason
     WHERE id = p_match_id;

    PERFORM public._team_cancel_swaps(p_match_id, NULL);
    -- Points: none for team modes (see header). Add idempotent rewards here if ever decided.
END;
$$;

-- Lazy maintenance, run (under the match lock) whenever someone reads or acts on the match.
CREATE OR REPLACE FUNCTION public._team_maintain(p_match_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
    v_m public.team_matches%ROWTYPE;
    v_stale RECORD;
    v_removed BOOLEAN := false;
    v_forfeit_team TEXT;
BEGIN
    SELECT * INTO v_m FROM public.team_matches WHERE id = p_match_id;
    IF v_m.id IS NULL THEN RETURN; END IF;

    -- expire old swap requests
    UPDATE public.team_swap_requests SET status = 'expired', responded_at = now()
     WHERE match_id = p_match_id AND status = 'pending' AND created_at < now() - interval '60 seconds';

    IF v_m.status IN ('waiting', 'countdown') THEN
        -- lobby: drop players whose heartbeat stopped
        FOR v_stale IN
            SELECT id, is_host FROM public.team_match_players
             WHERE match_id = p_match_id AND left_at IS NULL
               AND last_heartbeat_at < now() - interval '20 seconds'
        LOOP
            UPDATE public.team_match_players SET left_at = now(), is_host = false, ready_at = NULL
             WHERE id = v_stale.id;
            PERFORM public._team_cancel_swaps(p_match_id, v_stale.id);
            v_removed := true;
        END LOOP;

        IF v_removed THEN
            PERFORM public._team_reset_lineup(p_match_id);
            IF NOT EXISTS (SELECT 1 FROM public.team_match_players WHERE match_id = p_match_id AND left_at IS NULL) THEN
                UPDATE public.team_matches SET status = 'cancelled', ended_at = now() WHERE id = p_match_id;
                RETURN;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM public.team_match_players WHERE match_id = p_match_id AND left_at IS NULL AND is_host) THEN
                UPDATE public.team_match_players SET is_host = true
                 WHERE id = (SELECT id FROM public.team_match_players
                              WHERE match_id = p_match_id AND left_at IS NULL
                              ORDER BY joined_at LIMIT 1);
            END IF;
        END IF;
    END IF;

    SELECT * INTO v_m FROM public.team_matches WHERE id = p_match_id;

    -- countdown -> active when the authoritative start time has passed
    IF v_m.status = 'countdown' AND v_m.started_at IS NOT NULL AND now() >= v_m.started_at THEN
        UPDATE public.team_matches SET status = 'active' WHERE id = p_match_id;
        v_m.status := 'active';
    END IF;

    IF v_m.status = 'active' THEN
        -- disconnected for 30 s => that player forfeits and their team forfeits
        SELECT team INTO v_forfeit_team
          FROM public.team_match_players
         WHERE match_id = p_match_id AND left_at IS NULL AND forfeited_at IS NULL AND finished_at IS NULL
           AND last_heartbeat_at < now() - interval '30 seconds'
         ORDER BY last_heartbeat_at LIMIT 1;
        IF v_forfeit_team IS NOT NULL THEN
            UPDATE public.team_match_players SET forfeited_at = now()
             WHERE match_id = p_match_id AND left_at IS NULL AND forfeited_at IS NULL AND finished_at IS NULL
               AND last_heartbeat_at < now() - interval '30 seconds' AND team = v_forfeit_team;
            PERFORM public._team_finalize(p_match_id, v_forfeit_team, 'forfeit');
            RETURN;
        END IF;

        -- results overdue: finalise with missing results scored 0
        IF v_m.started_at IS NOT NULL
           AND now() > v_m.started_at + make_interval(secs => v_m.duration_seconds + 20) THEN
            PERFORM public._team_finalize(p_match_id, NULL, 'timeout');
        END IF;
    END IF;
END;
$$;

-- JSON view of a match for one participant. Exposes Player ID / name, never auth UUIDs.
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
               'is_host', p.is_host,
               'ready', p.ready_at IS NOT NULL,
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
            'capacity', (SELECT count(*) FROM public._team_seats(v_m.mode))
        ),
        'players', v_players,
        'swaps', v_swaps,
        'me', v_me,
        'server_now', now()
    );
END;
$$;

REVOKE ALL ON FUNCTION public._team_seats(TEXT)                       FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public._team_cancel_swaps(UUID, UUID)           FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public._team_reset_lineup(UUID)                 FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public._team_try_start(UUID)                    FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public._team_finalize(UUID, TEXT, TEXT)         FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public._team_maintain(UUID)                     FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public._team_state_json(UUID, UUID)             FROM public, anon, authenticated;

REVOKE ALL ON FUNCTION public.is_team_participant(UUID) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.is_team_participant(UUID) TO authenticated;

-------------------------------------------------------------------------------
-- 3. Realtime authorisation: topic team:<match uuid>, participants only
-------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Team participants can listen" ON realtime.messages;
DROP POLICY IF EXISTS "Team participants can publish" ON realtime.messages;

CREATE POLICY "Team participants can listen"
ON realtime.messages FOR SELECT
TO authenticated
USING (
    realtime.topic() ~ '^team:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    AND extension IN ('presence', 'broadcast')
    AND public.is_team_participant((substring(realtime.topic() from 6))::uuid)
);

CREATE POLICY "Team participants can publish"
ON realtime.messages FOR INSERT
TO authenticated
WITH CHECK (
    realtime.topic() ~ '^team:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
    AND extension IN ('presence', 'broadcast')
    AND public.is_team_participant((substring(realtime.topic() from 6))::uuid)
);

-------------------------------------------------------------------------------
-- 4. Client RPCs
-------------------------------------------------------------------------------

-- 4A. create
CREATE OR REPLACE FUNCTION public.team_create_room(p_display_name TEXT, p_mode TEXT, p_difficulty TEXT)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_anon BOOLEAN := COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false);
    v_name TEXT := trim(COALESCE(p_display_name, ''));
    v_code TEXT;
    v_id UUID;
    v_tries INT := 0;
    v_passage TEXT;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
    IF p_mode NOT IN ('2v2', '1v2') THEN RAISE EXCEPTION 'Invalid mode.'; END IF;
    IF p_difficulty NOT IN ('easy', 'hard') THEN RAISE EXCEPTION 'Invalid difficulty.'; END IF;
    IF v_name = '' OR length(v_name) > 20 THEN RAISE EXCEPTION 'Display name must be 1-20 characters.'; END IF;

    -- One active team room per player: leaving the previous lobby first keeps seats unambiguous.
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
            INSERT INTO public.team_matches (room_code, mode, identity_kind, difficulty, passage_key, text_seed)
            VALUES (
                v_code, p_mode, CASE WHEN v_anon THEN 'guest' ELSE 'registered' END, p_difficulty,
                CASE WHEN p_difficulty = 'hard' THEN v_passage END,
                CASE WHEN p_difficulty = 'easy' THEN floor(random() * 2147483647)::int END
            ) RETURNING id INTO v_id;
            EXIT;
        EXCEPTION WHEN unique_violation THEN
            -- room code collision; try another
        END;
    END LOOP;

    INSERT INTO public.team_match_players (match_id, uid, is_guest, display_name, team, slot, is_host)
    VALUES (v_id, v_uid, v_anon, v_name, 'A', 1, true);

    RETURN json_build_object('match_id', v_id, 'room_code', v_code);
END;
$$;

-- 4B. join (also the reconnect path: same player keeps the same seat)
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

    -- No mixing of registered users and guests.
    IF (v_anon AND v_m.identity_kind <> 'guest') OR (NOT v_anon AND v_m.identity_kind <> 'registered') THEN
        RAISE EXCEPTION 'This room is for % players only.', v_m.identity_kind;
    END IF;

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

-- 4C. state (participants only); also drives lazy maintenance
CREATE OR REPLACE FUNCTION public.team_get_state(p_match_id UUID)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.team_match_players WHERE match_id = p_match_id AND uid = v_uid) THEN
        RAISE EXCEPTION 'You are not a participant in this match.';
    END IF;
    PERFORM 1 FROM public.team_matches WHERE id = p_match_id FOR UPDATE;
    PERFORM public._team_maintain(p_match_id);
    RETURN public._team_state_json(p_match_id, v_uid);
END;
$$;

-- 4D. heartbeat
CREATE OR REPLACE FUNCTION public.team_heartbeat(p_match_id UUID)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
    UPDATE public.team_match_players SET last_heartbeat_at = now()
     WHERE match_id = p_match_id AND uid = auth.uid() AND left_at IS NULL;
$$;

-- 4E. ready
CREATE OR REPLACE FUNCTION public.team_set_ready(p_match_id UUID, p_ready BOOLEAN)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_status TEXT;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
    SELECT status INTO v_status FROM public.team_matches WHERE id = p_match_id FOR UPDATE;
    IF v_status IS NULL THEN RAISE EXCEPTION 'Match not found.'; END IF;
    PERFORM public._team_maintain(p_match_id);
    SELECT status INTO v_status FROM public.team_matches WHERE id = p_match_id;
    IF v_status <> 'waiting' THEN RAISE EXCEPTION 'The match is no longer in the lobby phase.'; END IF;

    UPDATE public.team_match_players
       SET ready_at = CASE WHEN p_ready THEN now() ELSE NULL END
     WHERE match_id = p_match_id AND uid = v_uid AND left_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'You are not an active participant in this match.'; END IF;

    IF p_ready THEN PERFORM public._team_try_start(p_match_id); END IF;
    RETURN public._team_state_json(p_match_id, v_uid);
END;
$$;

-- 4F. swap request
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

    SELECT * INTO v_tg FROM public.team_match_players
     WHERE id = p_target_player_id AND match_id = p_match_id AND left_at IS NULL;
    IF v_tg.id IS NULL THEN RAISE EXCEPTION 'That player is no longer in the room.'; END IF;
    IF v_tg.id = v_me.id THEN RAISE EXCEPTION 'You cannot swap with yourself.'; END IF;
    IF v_tg.team = v_me.team THEN RAISE EXCEPTION 'Choose a player on the other team.'; END IF;

    IF EXISTS (SELECT 1 FROM public.team_swap_requests
                WHERE match_id = p_match_id AND status = 'pending'
                  AND (requester_player_id IN (v_me.id, v_tg.id) OR target_player_id IN (v_me.id, v_tg.id))) THEN
        RAISE EXCEPTION 'A swap involving one of these players is already pending.';
    END IF;

    INSERT INTO public.team_swap_requests (match_id, requester_player_id, target_player_id)
    VALUES (p_match_id, v_me.id, v_tg.id);

    -- A pending swap blocks starting (_team_try_start); swaps are only accepted while 'waiting'.
    RETURN public._team_state_json(p_match_id, v_uid);
END;
$$;

-- 4G. swap response (target only)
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

    SELECT * INTO v_rq FROM public.team_match_players WHERE id = v_req.requester_player_id;
    IF v_rq.left_at IS NOT NULL OR v_rq.team = v_tg.team THEN
        UPDATE public.team_swap_requests SET status = 'cancelled', responded_at = now() WHERE id = v_req.id;
        RAISE EXCEPTION 'This swap is no longer valid.';
    END IF;

    -- Atomic exchange of seats (slot 0 is a transient parking value for the unique index).
    UPDATE public.team_match_players SET slot = 0 WHERE id = v_rq.id;
    UPDATE public.team_match_players SET team = v_rq.team, slot = v_rq.slot, ready_at = NULL WHERE id = v_tg.id;
    UPDATE public.team_match_players SET team = v_tg.team, slot = v_tg.slot, ready_at = NULL WHERE id = v_rq.id;

    UPDATE public.team_swap_requests SET status = 'accepted', responded_at = now() WHERE id = v_req.id;
    RETURN public._team_state_json(v_req.match_id, v_uid);
END;
$$;

-- 4H. swap cancel (requester only)
CREATE OR REPLACE FUNCTION public.team_cancel_swap(p_request_id UUID)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_match UUID;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
    SELECT s.match_id INTO v_match
      FROM public.team_swap_requests s
      JOIN public.team_match_players p ON p.id = s.requester_player_id
     WHERE s.id = p_request_id AND p.uid = v_uid;
    IF v_match IS NULL THEN RAISE EXCEPTION 'Swap request not found.'; END IF;

    PERFORM 1 FROM public.team_matches WHERE id = v_match FOR UPDATE;
    UPDATE public.team_swap_requests SET status = 'cancelled', responded_at = now()
     WHERE id = p_request_id AND status = 'pending';
    PERFORM public._team_try_start(v_match);
    RETURN public._team_state_json(v_match, v_uid);
END;
$$;

-- 4I. leave (lobby: leave seat; active: forfeit; completed: leave results)
CREATE OR REPLACE FUNCTION public.team_leave(p_match_id UUID)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID := auth.uid();
    v_m public.team_matches%ROWTYPE;
    v_p public.team_match_players%ROWTYPE;
BEGIN
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
    SELECT * INTO v_m FROM public.team_matches WHERE id = p_match_id FOR UPDATE;
    IF v_m.id IS NULL THEN RAISE EXCEPTION 'Match not found.'; END IF;
    SELECT * INTO v_p FROM public.team_match_players
     WHERE match_id = p_match_id AND uid = v_uid AND left_at IS NULL;
    IF v_p.id IS NULL THEN RETURN NULL; END IF; -- already gone

    PERFORM public._team_maintain(p_match_id);
    SELECT * INTO v_m FROM public.team_matches WHERE id = p_match_id;

    IF v_m.status IN ('waiting', 'countdown') THEN
        UPDATE public.team_match_players SET left_at = now(), is_host = false, ready_at = NULL WHERE id = v_p.id;
        PERFORM public._team_cancel_swaps(p_match_id, v_p.id);
        PERFORM public._team_reset_lineup(p_match_id);
        IF NOT EXISTS (SELECT 1 FROM public.team_match_players WHERE match_id = p_match_id AND left_at IS NULL) THEN
            UPDATE public.team_matches SET status = 'cancelled', ended_at = now() WHERE id = p_match_id;
        ELSIF v_p.is_host THEN
            UPDATE public.team_match_players SET is_host = true
             WHERE id = (SELECT id FROM public.team_match_players
                          WHERE match_id = p_match_id AND left_at IS NULL ORDER BY joined_at LIMIT 1);
        END IF;
    ELSIF v_m.status = 'active' THEN
        IF v_p.forfeited_at IS NULL THEN
            UPDATE public.team_match_players SET forfeited_at = now() WHERE id = v_p.id;
            PERFORM public._team_finalize(p_match_id, v_p.team, 'forfeit');
        END IF;
    ELSE
        UPDATE public.team_match_players SET left_results_at = COALESCE(left_results_at, now()) WHERE id = v_p.id;
        -- also leave a rematch lobby that has not started yet
        IF v_m.rematch_match_id IS NOT NULL THEN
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

-- 4J. explicit forfeit
CREATE OR REPLACE FUNCTION public.team_forfeit(p_match_id UUID)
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

    SELECT * INTO v_p FROM public.team_match_players
     WHERE match_id = p_match_id AND uid = v_uid AND left_at IS NULL;
    IF v_p.id IS NULL THEN RAISE EXCEPTION 'You are not an active participant in this match.'; END IF;

    PERFORM public._team_maintain(p_match_id);
    SELECT status INTO v_status FROM public.team_matches WHERE id = p_match_id;

    -- Repeated / concurrent calls: once finished nothing changes.
    IF v_status IN ('countdown', 'active') THEN
        UPDATE public.team_match_players SET forfeited_at = COALESCE(forfeited_at, now()) WHERE id = v_p.id;
        PERFORM public._team_finalize(p_match_id, v_p.team, 'forfeit');
    ELSIF v_status = 'waiting' THEN
        RAISE EXCEPTION 'The match has not started yet. Use Leave instead.';
    END IF;
    RETURN public._team_state_json(p_match_id, v_uid);
END;
$$;

-- 4K. submit final result (server validates and decides; client never sends a winner/score)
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
    IF p_wpm IS NULL OR p_wpm < 0 OR p_wpm > 400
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
    IF v_elapsed < v_m.duration_seconds AND NOT (p_progress >= 100 AND v_elapsed >= 5) THEN
        RETURN json_build_object('ok', false, 'reason', 'too_early'); -- clock skew; client retries
    END IF;

    UPDATE public.team_match_players
       SET final_wpm = p_wpm, final_accuracy = p_accuracy, final_progress = p_progress, finished_at = now()
     WHERE id = v_p.id AND finished_at IS NULL;

    -- Finalise once every non-forfeited active player has a result.
    IF NOT EXISTS (
        SELECT 1 FROM public.team_match_players
         WHERE match_id = p_match_id AND left_at IS NULL AND forfeited_at IS NULL AND finished_at IS NULL
    ) THEN
        PERFORM public._team_finalize(p_match_id, NULL, 'completed');
    END IF;

    RETURN public._team_state_json(p_match_id, v_uid);
END;
$$;

-- 4L. rematch: create-or-join the single follow-up room (original, still-present participants only)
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
                    (room_code, mode, identity_kind, difficulty, passage_key, text_seed, previous_match_id)
                VALUES (
                    v_code, v_old.mode, v_old.identity_kind, v_old.difficulty,
                    CASE WHEN v_old.difficulty = 'hard' THEN v_passage END,
                    CASE WHEN v_old.difficulty = 'easy' THEN floor(random() * 2147483647)::int END,
                    v_old.id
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

        -- keep the previous seat when free, otherwise the first free seat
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

-------------------------------------------------------------------------------
-- 5. Grants
-------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.team_create_room(TEXT, TEXT, TEXT)          FROM public, anon;
REVOKE ALL ON FUNCTION public.team_join_room(TEXT, TEXT)                  FROM public, anon;
REVOKE ALL ON FUNCTION public.team_get_state(UUID)                        FROM public, anon;
REVOKE ALL ON FUNCTION public.team_heartbeat(UUID)                        FROM public, anon;
REVOKE ALL ON FUNCTION public.team_set_ready(UUID, BOOLEAN)               FROM public, anon;
REVOKE ALL ON FUNCTION public.team_request_swap(UUID, UUID)               FROM public, anon;
REVOKE ALL ON FUNCTION public.team_respond_swap(UUID, BOOLEAN)            FROM public, anon;
REVOKE ALL ON FUNCTION public.team_cancel_swap(UUID)                      FROM public, anon;
REVOKE ALL ON FUNCTION public.team_leave(UUID)                            FROM public, anon;
REVOKE ALL ON FUNCTION public.team_forfeit(UUID)                          FROM public, anon;
REVOKE ALL ON FUNCTION public.team_submit_result(UUID, NUMERIC, NUMERIC, NUMERIC) FROM public, anon;
REVOKE ALL ON FUNCTION public.team_rematch(UUID)                          FROM public, anon;

GRANT EXECUTE ON FUNCTION public.team_create_room(TEXT, TEXT, TEXT)       TO authenticated;
GRANT EXECUTE ON FUNCTION public.team_join_room(TEXT, TEXT)               TO authenticated;
GRANT EXECUTE ON FUNCTION public.team_get_state(UUID)                     TO authenticated;
GRANT EXECUTE ON FUNCTION public.team_heartbeat(UUID)                     TO authenticated;
GRANT EXECUTE ON FUNCTION public.team_set_ready(UUID, BOOLEAN)            TO authenticated;
GRANT EXECUTE ON FUNCTION public.team_request_swap(UUID, UUID)            TO authenticated;
GRANT EXECUTE ON FUNCTION public.team_respond_swap(UUID, BOOLEAN)         TO authenticated;
GRANT EXECUTE ON FUNCTION public.team_cancel_swap(UUID)                   TO authenticated;
GRANT EXECUTE ON FUNCTION public.team_leave(UUID)                         TO authenticated;
GRANT EXECUTE ON FUNCTION public.team_forfeit(UUID)                       TO authenticated;
GRANT EXECUTE ON FUNCTION public.team_submit_result(UUID, NUMERIC, NUMERIC, NUMERIC) TO authenticated;
GRANT EXECUTE ON FUNCTION public.team_rematch(UUID)                       TO authenticated;

NOTIFY pgrst, 'reload schema';
