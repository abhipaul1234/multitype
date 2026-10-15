-- Migration 012: rematch availability when a player leaves Results + four-digit Player ID
--
-- A. Rematch availability
--    * match_players.left_results_at : durable "this player deliberately left the Results screen"
--    * leave_results_screen(match)   : idempotent client RPC; records it and cancels any pending request
--    * rematch_unavailable_reason()  : single internal rule used by request/respond/get
--        - you_left / opponent_left          : someone pressed Exit on Results (or left the match)
--        - opponent_disconnected             : opponent heartbeat silent for 30s (expiry policy;
--                                              nothing is recorded, it recovers if they reconnect)
--    * request_rematch / respond_rematch / get_rematch_state are replaced to apply the rule.
--    The completed match, its metrics, Final Score, winner and point_transactions are never touched.
--
-- B. Player ID
--    * player_codes(user_id PK, code UNIQUE 4 digits) + get_or_create_player_code()
--    The Supabase Auth UUID stays the only internal identity; the code is display-only.

-------------------------------------------------------------------------------
-- A1. Column
-------------------------------------------------------------------------------
ALTER TABLE public.match_players ADD COLUMN IF NOT EXISTS left_results_at TIMESTAMPTZ;

-------------------------------------------------------------------------------
-- A2. Internal availability rule
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.rematch_unavailable_reason(p_match_id UUID, p_me_id UUID)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_opp_id UUID;
    v_hb TIMESTAMPTZ;
BEGIN
    IF EXISTS (
        SELECT 1 FROM public.match_players
        WHERE match_id = p_match_id AND id = p_me_id AND left_results_at IS NOT NULL
    ) THEN
        RETURN 'you_left';
    END IF;

    IF EXISTS (
        SELECT 1 FROM public.match_players
        WHERE match_id = p_match_id AND id <> p_me_id AND left_results_at IS NOT NULL
    ) THEN
        RETURN 'opponent_left';
    END IF;

    SELECT id, last_heartbeat_at INTO v_opp_id, v_hb
    FROM public.match_players
    WHERE match_id = p_match_id AND id <> p_me_id AND left_at IS NULL
    ORDER BY player_slot
    LIMIT 1;

    IF v_opp_id IS NULL THEN
        RETURN 'opponent_left';
    END IF;

    IF v_hb IS NOT NULL AND v_hb < now() - interval '30 seconds' THEN
        RETURN 'opponent_disconnected';
    END IF;

    RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.rematch_unavailable_reason(UUID, UUID) FROM public, anon, authenticated;

-------------------------------------------------------------------------------
-- A3. leave_results_screen  (explicit exit; idempotent)
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.leave_results_screen(p_match_id UUID)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID;
    v_status TEXT;
    v_me_id UUID;
BEGIN
    v_uid := auth.uid();
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;

    -- Same lock order as the rematch RPCs: matches row first.
    SELECT status INTO v_status FROM public.matches WHERE id = p_match_id FOR UPDATE;
    IF v_status IS NULL THEN RAISE EXCEPTION 'Match not found.'; END IF;

    SELECT id INTO v_me_id
    FROM public.match_players
    WHERE match_id = p_match_id
      AND ((user_id = v_uid AND guest_id IS NULL) OR (guest_id = v_uid AND user_id IS NULL))
      AND left_at IS NULL
    FOR UPDATE;

    -- Not (or no longer) a participant: nothing to record, nothing to leak.
    IF v_me_id IS NULL THEN
        RETURN json_build_object('status', 'not_participant');
    END IF;

    -- Only a completed match has a Results screen.
    IF v_status <> 'completed' THEN
        RETURN json_build_object('status', 'not_completed');
    END IF;

    UPDATE public.match_players
    SET left_results_at = now()
    WHERE id = v_me_id AND left_results_at IS NULL;

    -- Any request still waiting on this match can no longer be fulfilled.
    UPDATE public.rematch_requests
    SET status = 'cancelled', responded_at = now()
    WHERE original_match_id = p_match_id AND status = 'pending';

    RETURN json_build_object('status', 'left');
END;
$$;
REVOKE ALL ON FUNCTION public.leave_results_screen(UUID) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.leave_results_screen(UUID) TO authenticated;

-------------------------------------------------------------------------------
-- A4. request_rematch (migration 010 logic + availability rule)
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.request_rematch(p_match_id UUID)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID;
    v_match_status TEXT;
    v_me_id UUID;
    v_opp_id UUID;
    v_req RECORD;
    v_req_status TEXT;
    v_new_match UUID;
    v_new_req_id UUID;
    v_reason TEXT;
BEGIN
    v_uid := auth.uid();
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;

    SELECT status INTO v_match_status FROM public.matches WHERE id = p_match_id FOR UPDATE;
    IF v_match_status IS NULL THEN RAISE EXCEPTION 'Match not found.'; END IF;
    IF v_match_status <> 'completed' THEN
        RAISE EXCEPTION 'A rematch can only be requested after the match is completed.';
    END IF;

    SELECT id INTO v_me_id
    FROM public.match_players
    WHERE match_id = p_match_id
      AND ((user_id = v_uid AND guest_id IS NULL) OR (guest_id = v_uid AND user_id IS NULL))
      AND left_at IS NULL;
    IF v_me_id IS NULL THEN RAISE EXCEPTION 'Not an active participant.'; END IF;

    SELECT * INTO v_req FROM public.rematch_requests WHERE original_match_id = p_match_id FOR UPDATE;

    IF FOUND THEN
        v_req_status := v_req.status;
        IF v_req_status = 'pending' AND v_req.expires_at <= now() THEN
            UPDATE public.rematch_requests SET status = 'expired', responded_at = now() WHERE id = v_req.id;
            v_req_status := 'expired';
        END IF;

        -- An already-accepted rematch stays reachable (idempotent) regardless of later exits.
        IF v_req_status = 'accepted' THEN
            RETURN json_build_object('status', 'accepted', 'request_id', v_req.id, 'new_match_id', v_req.new_match_id);
        END IF;
    END IF;

    -- Availability: nobody has left Results, opponent still present.
    v_reason := public.rematch_unavailable_reason(p_match_id, v_me_id);
    IF v_reason IS NOT NULL THEN
        RAISE EXCEPTION 'REMATCH_UNAVAILABLE:%', v_reason;
    END IF;

    SELECT id INTO v_opp_id
    FROM public.match_players
    WHERE match_id = p_match_id AND id <> v_me_id AND left_at IS NULL
    ORDER BY player_slot
    LIMIT 1;

    IF v_req.id IS NOT NULL THEN
        IF v_req_status = 'pending' THEN
            IF v_req.requester_player_id = v_me_id THEN
                RETURN json_build_object('status', 'pending', 'request_id', v_req.id, 'requester_is_me', true);
            END IF;

            -- Opponent already asked: both want a rematch -> accept immediately.
            v_new_match := public.create_rematch_match(p_match_id, v_req.requester_player_id, v_req.recipient_player_id);
            UPDATE public.rematch_requests
            SET status = 'accepted', new_match_id = v_new_match, responded_at = now()
            WHERE id = v_req.id;
            RETURN json_build_object('status', 'accepted', 'request_id', v_req.id, 'new_match_id', v_new_match);
        END IF;

        -- declined / expired / cancelled: allow a fresh request on the same row.
        UPDATE public.rematch_requests
        SET status = 'pending',
            requester_player_id = v_me_id,
            recipient_player_id = v_opp_id,
            new_match_id = NULL,
            created_at = now(),
            expires_at = now() + interval '60 seconds',
            responded_at = NULL
        WHERE id = v_req.id;
        RETURN json_build_object('status', 'pending', 'request_id', v_req.id, 'requester_is_me', true);
    END IF;

    INSERT INTO public.rematch_requests (original_match_id, requester_player_id, recipient_player_id, expires_at)
    VALUES (p_match_id, v_me_id, v_opp_id, now() + interval '60 seconds')
    RETURNING id INTO v_new_req_id;

    RETURN json_build_object('status', 'pending', 'request_id', v_new_req_id, 'requester_is_me', true);
END;
$$;
REVOKE ALL ON FUNCTION public.request_rematch(UUID) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.request_rematch(UUID) TO authenticated;

-------------------------------------------------------------------------------
-- A5. respond_rematch (migration 010 logic; accept re-checks availability)
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.respond_rematch(p_request_id UUID, p_accept BOOLEAN)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID;
    v_orig UUID;
    v_locked UUID;
    v_req RECORD;
    v_me_id UUID;
    v_new_match UUID;
    v_reason TEXT;
BEGIN
    v_uid := auth.uid();
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
    IF p_accept IS NULL THEN RAISE EXCEPTION 'Response required.'; END IF;

    SELECT original_match_id INTO v_orig FROM public.rematch_requests WHERE id = p_request_id;
    IF v_orig IS NULL THEN RAISE EXCEPTION 'Rematch request not found.'; END IF;

    SELECT id INTO v_locked FROM public.matches WHERE id = v_orig FOR UPDATE;
    SELECT * INTO v_req FROM public.rematch_requests WHERE id = p_request_id FOR UPDATE;

    SELECT id INTO v_me_id
    FROM public.match_players
    WHERE match_id = v_orig
      AND ((user_id = v_uid AND guest_id IS NULL) OR (guest_id = v_uid AND user_id IS NULL))
      AND left_at IS NULL;

    IF v_me_id IS NULL OR v_me_id <> v_req.recipient_player_id THEN
        RAISE EXCEPTION 'Only the invited player can respond to this rematch.';
    END IF;

    IF v_req.status = 'pending' AND v_req.expires_at <= now() THEN
        UPDATE public.rematch_requests SET status = 'expired', responded_at = now() WHERE id = v_req.id;
        RETURN json_build_object('status', 'expired', 'request_id', v_req.id);
    END IF;

    IF v_req.status <> 'pending' THEN
        RETURN json_build_object('status', v_req.status, 'request_id', v_req.id, 'new_match_id', v_req.new_match_id);
    END IF;

    IF NOT p_accept THEN
        UPDATE public.rematch_requests SET status = 'declined', responded_at = now() WHERE id = v_req.id;
        RETURN json_build_object('status', 'declined', 'request_id', v_req.id);
    END IF;

    -- Accepting needs the requester to still be there (not exited Results, still present).
    v_reason := public.rematch_unavailable_reason(v_orig, v_me_id);
    IF v_reason IS NOT NULL THEN
        UPDATE public.rematch_requests SET status = 'cancelled', responded_at = now() WHERE id = v_req.id;
        RETURN json_build_object('status', 'cancelled', 'request_id', v_req.id, 'reason', v_reason);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM public.match_players WHERE id = v_req.requester_player_id AND left_at IS NULL
    ) THEN
        UPDATE public.rematch_requests SET status = 'cancelled', responded_at = now() WHERE id = v_req.id;
        RETURN json_build_object('status', 'cancelled', 'request_id', v_req.id, 'reason', 'opponent_left');
    END IF;

    v_new_match := public.create_rematch_match(v_orig, v_req.requester_player_id, v_req.recipient_player_id);

    UPDATE public.rematch_requests
    SET status = 'accepted', new_match_id = v_new_match, responded_at = now()
    WHERE id = v_req.id;

    RETURN json_build_object('status', 'accepted', 'request_id', v_req.id, 'new_match_id', v_new_match);
END;
$$;
REVOKE ALL ON FUNCTION public.respond_rematch(UUID, BOOLEAN) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.respond_rematch(UUID, BOOLEAN) TO authenticated;

-------------------------------------------------------------------------------
-- A6. get_rematch_state (adds `available` + `unavailable_reason`)
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_rematch_state(p_match_id UUID)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID;
    v_me_id UUID;
    v_req RECORD;
    v_status TEXT;
    v_requester_name TEXT;
    v_reason TEXT;
BEGIN
    v_uid := auth.uid();
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;

    SELECT id INTO v_me_id
    FROM public.match_players
    WHERE match_id = p_match_id
      AND ((user_id = v_uid AND guest_id IS NULL) OR (guest_id = v_uid AND user_id IS NULL))
      AND left_at IS NULL;
    IF v_me_id IS NULL THEN RAISE EXCEPTION 'Not an active participant.'; END IF;

    v_reason := public.rematch_unavailable_reason(p_match_id, v_me_id);

    SELECT * INTO v_req FROM public.rematch_requests WHERE original_match_id = p_match_id;
    IF NOT FOUND THEN
        RETURN json_build_object('status', 'none', 'available', v_reason IS NULL, 'unavailable_reason', v_reason);
    END IF;

    v_status := v_req.status;
    IF v_status = 'pending' AND v_req.expires_at <= now() THEN
        v_status := 'expired';
    END IF;

    SELECT display_name INTO v_requester_name
    FROM public.match_players WHERE id = v_req.requester_player_id;

    RETURN json_build_object(
        'status', v_status,
        'request_id', v_req.id,
        'requester_is_me', (v_req.requester_player_id = v_me_id),
        'requester_name', v_requester_name,
        'new_match_id', v_req.new_match_id,
        'expires_at', v_req.expires_at,
        -- an accepted rematch is always reachable; otherwise follow the availability rule
        'available', (v_status = 'accepted' OR v_reason IS NULL),
        'unavailable_reason', CASE WHEN v_status = 'accepted' THEN NULL ELSE v_reason END
    );
END;
$$;
REVOKE ALL ON FUNCTION public.get_rematch_state(UUID) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.get_rematch_state(UUID) TO authenticated;


-------------------------------------------------------------------------------
-- B. Four-digit Player ID (display only)
-------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.player_codes (
    user_id    UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    code       TEXT NOT NULL CHECK (code ~ '^[0-9]{4}$'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT player_codes_code_key UNIQUE (code)
);

ALTER TABLE public.player_codes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.player_codes FROM anon, authenticated;
-- No policies / grants: read and written only through get_or_create_player_code().

CREATE OR REPLACE FUNCTION public.get_or_create_player_code()
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID;
    v_existing TEXT;
    v_code TEXT;
    v_tries INT := 0;
BEGIN
    v_uid := auth.uid();
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;

    -- Registered accounts only; guests have no persistent identity.
    IF COALESCE((auth.jwt() ->> 'is_anonymous')::boolean, false) THEN
        RAISE EXCEPTION 'Guests do not have a Player ID.';
    END IF;

    SELECT code INTO v_existing FROM public.player_codes WHERE user_id = v_uid;
    IF v_existing IS NOT NULL THEN
        RETURN v_existing;
    END IF;

    LOOP
        v_code := lpad(floor(random() * 10000)::int::text, 4, '0');
        BEGIN
            INSERT INTO public.player_codes (user_id, code) VALUES (v_uid, v_code);
            RETURN v_code;
        EXCEPTION WHEN unique_violation THEN
            -- Either a concurrent call already created this user's code, or the 4 digits collided.
            SELECT code INTO v_existing FROM public.player_codes WHERE user_id = v_uid;
            IF v_existing IS NOT NULL THEN
                RETURN v_existing;
            END IF;
        END;

        v_tries := v_tries + 1;
        IF v_tries > 200 THEN
            RAISE EXCEPTION 'No free Player ID available.';
        END IF;
    END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION public.get_or_create_player_code() FROM public, anon;
GRANT EXECUTE ON FUNCTION public.get_or_create_player_code() TO authenticated;

NOTIFY pgrst, 'reload schema';
