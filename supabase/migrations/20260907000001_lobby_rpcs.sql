-- Migration: 1v1 Lobby RPCs and Realtime Authorization
-- Description: Secure SECURITY DEFINER functions for room management and Realtime RLS.

-------------------------------------------------------------------------------
-- 0. Database Constraint Revisions
-------------------------------------------------------------------------------
ALTER TABLE public.match_players ADD COLUMN IF NOT EXISTS last_heartbeat_at TIMESTAMPTZ DEFAULT now();

-- Drop the unconditional unique constraints from Prompt 3 to allow reconnection/rejoin
ALTER TABLE public.match_players DROP CONSTRAINT IF EXISTS match_players_match_id_user_id_key;
ALTER TABLE public.match_players DROP CONSTRAINT IF EXISTS match_players_match_id_guest_id_key;
ALTER TABLE public.match_players DROP CONSTRAINT IF EXISTS match_players_match_id_player_slot_key;
ALTER TABLE public.match_players DROP CONSTRAINT IF EXISTS unique_match_player_slot;

-- Create partial unique indexes that only enforce uniqueness for active participants
CREATE UNIQUE INDEX IF NOT EXISTS match_players_active_user_idx 
    ON public.match_players(match_id, user_id) 
    WHERE left_at IS NULL AND user_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS match_players_active_guest_idx 
    ON public.match_players(match_id, guest_id) 
    WHERE left_at IS NULL AND guest_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS match_players_active_slot_idx 
    ON public.match_players(match_id, player_slot) 
    WHERE left_at IS NULL;


-------------------------------------------------------------------------------
-- 1. Helper Functions (Fix for RLS Recursion)
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_match_participant(p_match_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = ''
AS $$
    SELECT EXISTS (
        SELECT 1 FROM public.match_players 
        WHERE match_id = p_match_id 
        AND (user_id = auth.uid() OR guest_id = auth.uid())
        AND left_at IS NULL
    );
$$;
REVOKE EXECUTE ON FUNCTION public.is_match_participant(UUID) FROM public;
GRANT EXECUTE ON FUNCTION public.is_match_participant(UUID) TO authenticated;


-------------------------------------------------------------------------------
-- 2. Realtime RLS Policies
-------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Participants can listen to their match channel" ON realtime.messages;
DROP POLICY IF EXISTS "Participants can publish to their match channel" ON realtime.messages;

-- Policy to allow active participants to subscribe (SELECT) to Presence and Broadcasts.
-- Hardened regex topic check to ensure it strictly matches room:<uuid>
CREATE POLICY "Participants can listen to their match channel"
ON realtime.messages FOR SELECT
TO authenticated
USING (
    realtime.topic() ~ '^room:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' AND
    extension IN ('presence', 'broadcast') AND
    public.is_match_participant((substring(realtime.topic() from 6))::uuid)
);

-- Policy to allow active participants to publish (INSERT) to Presence and Broadcasts.
CREATE POLICY "Participants can publish to their match channel"
ON realtime.messages FOR INSERT
TO authenticated
WITH CHECK (
    realtime.topic() ~ '^room:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' AND
    extension IN ('presence', 'broadcast') AND
    public.is_match_participant((substring(realtime.topic() from 6))::uuid)
);


-------------------------------------------------------------------------------
-- 3. SECURITY DEFINER RPCs
-------------------------------------------------------------------------------

-- 3A. create_1v1_room
CREATE OR REPLACE FUNCTION public.create_1v1_room(p_display_name TEXT, p_passage_key TEXT)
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
BEGIN
    v_uid := auth.uid();
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Not authenticated';
    END IF;

    -- Validate display name
    IF p_display_name IS NULL OR trim(p_display_name) = '' THEN
        RAISE EXCEPTION 'Display name cannot be empty.';
    END IF;
    IF length(trim(p_display_name)) > 20 THEN
        RAISE EXCEPTION 'Display name is too long.';
    END IF;

    -- Validate passage key format (must exactly match supported passage identifiers)
    IF p_passage_key NOT IN ('PASSAGE 01', 'PASSAGE 02', 'PASSAGE 03', 'PASSAGE 04', 'PASSAGE 05', 'PASSAGE 06', 'PASSAGE 07', 'PASSAGE 08', 'PASSAGE 09', 'PASSAGE 10') THEN
        RAISE EXCEPTION 'Invalid passage identifier. Must be an exact supported passage.';
    END IF;
    
    v_is_anon := COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false);
    
    -- Race-safe room code generation loop
    LOOP
        v_room_code := lpad(floor(random() * 10000)::text, 4, '0');
        
        BEGIN
            INSERT INTO public.matches (room_code, created_by_user_id, mode, status, passage_key)
            VALUES (
                v_room_code,
                CASE WHEN v_is_anon THEN NULL ELSE v_uid END,
                '1v1',
                'waiting',
                p_passage_key
            ) RETURNING id INTO v_match_id;

            EXIT;
        EXCEPTION WHEN unique_violation THEN
            -- Collision detected on the unique_active_room_code index, continue loop to generate a new code
        END;
        
        v_collision_count := v_collision_count + 1;
        IF v_collision_count > 100 THEN
            RAISE EXCEPTION 'Could not generate unique room code. Too many active rooms.';
        END IF;
    END LOOP;

    -- Insert host participant
    INSERT INTO public.match_players (match_id, user_id, guest_id, display_name, player_slot, is_host)
    VALUES (
        v_match_id,
        CASE WHEN v_is_anon THEN NULL ELSE v_uid END,
        CASE WHEN v_is_anon THEN v_uid ELSE NULL END,
        trim(p_display_name),
        1,
        true
    );

    RETURN json_build_object('match_id', v_match_id, 'room_code', v_room_code);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.create_1v1_room(TEXT, TEXT) FROM public;
GRANT EXECUTE ON FUNCTION public.create_1v1_room(TEXT, TEXT) TO authenticated;


-- 3B. join_1v1_room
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

    -- Validate display name
    IF p_display_name IS NULL OR trim(p_display_name) = '' THEN
        RAISE EXCEPTION 'Display name cannot be empty.';
    END IF;
    IF length(trim(p_display_name)) > 20 THEN
        RAISE EXCEPTION 'Display name is too long.';
    END IF;

    v_is_anon := COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false);

    -- Find match and lock it
    SELECT id, status INTO v_match_id, v_status
    FROM public.matches
    WHERE room_code = p_room_code 
      AND status IN ('waiting', 'ready', 'countdown', 'active', 'completed')
    FOR UPDATE;

    IF v_match_id IS NULL THEN
        RAISE EXCEPTION 'Room not found.';
    END IF;

    -- Reconnection Handling: secure rejoin/reconnect path
    IF public.is_match_participant(v_match_id) THEN
        IF v_status IN ('active', 'completed') THEN
            RAISE EXCEPTION 'Cannot rejoin an active or completed match.';
        END IF;

        -- Reset heartbeat since they reconnected
        UPDATE public.match_players 
        SET last_heartbeat_at = now() 
        WHERE match_id = v_match_id AND (user_id = v_uid OR guest_id = v_uid) AND left_at IS NULL;
        
        RETURN json_build_object('match_id', v_match_id);
    END IF;

    -- If not reconnecting, they must be a new joiner. Room must be waiting.
    IF v_status != 'waiting' THEN
        RAISE EXCEPTION 'Room is no longer waiting.';
    END IF;

    -- Verify player count
    SELECT count(*) INTO v_player_count
    FROM public.match_players
    WHERE match_id = v_match_id AND left_at IS NULL;

    IF v_player_count >= 2 THEN
        RAISE EXCEPTION 'Room is full.';
    END IF;

    -- Insert joiner participant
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
REVOKE EXECUTE ON FUNCTION public.join_1v1_room(TEXT, TEXT) FROM public;
GRANT EXECUTE ON FUNCTION public.join_1v1_room(TEXT, TEXT) TO authenticated;


-- 3C. set_player_ready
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

    -- Harden concurrent state transitions by locking the match row first
    SELECT status INTO v_match_status FROM public.matches WHERE id = p_match_id FOR UPDATE;

    IF v_match_status NOT IN ('waiting', 'ready', 'countdown') THEN
        RAISE EXCEPTION 'Match has already progressed past the ready phase.';
    END IF;

    -- Find the participant row
    SELECT id INTO v_player_id
    FROM public.match_players
    WHERE match_id = p_match_id 
      AND (user_id = v_uid OR guest_id = v_uid)
      AND left_at IS NULL
    FOR UPDATE;

    IF v_player_id IS NULL THEN
        RAISE EXCEPTION 'You are not an active participant in this match.';
    END IF;

    -- Update readiness
    UPDATE public.match_players
    SET ready_at = CASE WHEN p_is_ready THEN now() ELSE NULL END
    WHERE id = v_player_id;

    -- Count total and ready players
    SELECT count(*), count(ready_at)
    INTO v_player_count, v_ready_count
    FROM public.match_players
    WHERE match_id = p_match_id AND left_at IS NULL;

    -- Accurate Match Readiness State Machine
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
        -- Fallback
        v_new_status := 'waiting';
        v_started_at := NULL;
    END IF;

    UPDATE public.matches
    SET status = v_new_status, started_at = v_started_at
    WHERE id = p_match_id;

    RETURN json_build_object('status', v_new_status, 'started_at', v_started_at);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.set_player_ready(UUID, BOOLEAN) FROM public;
GRANT EXECUTE ON FUNCTION public.set_player_ready(UUID, BOOLEAN) TO authenticated;


-- 3D. leave_1v1_room
CREATE OR REPLACE FUNCTION public.leave_1v1_room(p_match_id UUID)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID;
    v_player_id UUID;
    v_is_host BOOLEAN;
    v_match_status TEXT;
BEGIN
    v_uid := auth.uid();
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Not authenticated';
    END IF;

    -- Lock the match row first
    SELECT status INTO v_match_status FROM public.matches WHERE id = p_match_id FOR UPDATE;

    SELECT id, is_host INTO v_player_id, v_is_host
    FROM public.match_players
    WHERE match_id = p_match_id 
      AND (user_id = v_uid OR guest_id = v_uid)
      AND left_at IS NULL
    FOR UPDATE;

    IF v_player_id IS NULL THEN
        RETURN;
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
REVOKE EXECUTE ON FUNCTION public.leave_1v1_room(UUID) FROM public;
GRANT EXECUTE ON FUNCTION public.leave_1v1_room(UUID) TO authenticated;


-- 3E. lobby_heartbeat (Active participants ping this every 5s)
CREATE OR REPLACE FUNCTION public.lobby_heartbeat(p_match_id UUID)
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

    UPDATE public.match_players
    SET last_heartbeat_at = now()
    WHERE match_id = p_match_id 
      AND (user_id = v_uid OR guest_id = v_uid)
      AND left_at IS NULL;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.lobby_heartbeat(UUID) FROM public;
GRANT EXECUTE ON FUNCTION public.lobby_heartbeat(UUID) TO authenticated;


-- 3F. cleanup_stale_players (Evaluates server-side heartbeat timestamps)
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

    -- Caller must be an active participant (or the host) to trigger cleanup
    IF NOT public.is_match_participant(p_match_id) THEN
        RAISE EXCEPTION 'Not an active participant';
    END IF;

    -- Lock match row first
    SELECT status INTO v_match_status FROM public.matches WHERE id = p_match_id FOR UPDATE;
    
    -- Ensure match hasn't started (if it's active, we don't reset lobby state)
    IF v_match_status IN ('active', 'completed') THEN
        RETURN;
    END IF;

    -- Iterate through players in this match who have not sent a heartbeat in 15 seconds
    FOR v_stale_player IN 
        SELECT id, is_host 
        FROM public.match_players
        WHERE match_id = p_match_id 
          AND left_at IS NULL
          AND last_heartbeat_at < now() - interval '15 seconds'
        FOR UPDATE
    LOOP
        -- Mark as left
        UPDATE public.match_players
        SET left_at = now(), ready_at = NULL
        WHERE id = v_stale_player.id;

        -- Apply state changes authoritatively
        IF v_stale_player.is_host THEN
            UPDATE public.matches
            SET status = 'cancelled'
            WHERE id = p_match_id;
            RETURN; -- Room cancelled, no need to process other players
        ELSE
            UPDATE public.matches
            SET status = 'waiting', started_at = NULL
            WHERE id = p_match_id;
        END IF;
    END LOOP;
END;
$$;
REVOKE EXECUTE ON FUNCTION public.cleanup_stale_players(UUID) FROM public;
GRANT EXECUTE ON FUNCTION public.cleanup_stale_players(UUID) TO authenticated;


-------------------------------------------------------------------------------
-- 4. Update RLS Policies from Prompt 3 to support Anonymous Auth
-------------------------------------------------------------------------------
DROP POLICY IF EXISTS "Users can view matches they participate in" ON public.matches;
DROP POLICY IF EXISTS "Users can view participants of their matches" ON public.match_players;
DROP POLICY IF EXISTS "Users can update their own participant record" ON public.match_players;

CREATE POLICY "Users can view matches they participate in" ON public.matches
    FOR SELECT TO authenticated
    USING (
        public.is_match_participant(id)
        OR created_by_user_id = auth.uid()
    );

CREATE POLICY "Users can view participants of their matches" ON public.match_players
    FOR SELECT TO authenticated
    USING (
        public.is_match_participant(match_id)
    );
