-- Migration 010: Rematch requests, immediate explicit forfeit, 20-point forfeit compensation
--
-- Adds:
--   * match_players.forfeited_at                    (durable record of an explicit Forfeit)
--   * public.point_transactions                      (minimal points ledger; future leaderboard source)
--   * public.rematch_requests                        (persistent rematch state, one row per original match)
--   * forfeit_match(uuid)                            (client RPC: explicit forfeit -> immediate completion)
--   * request_rematch / respond_rematch / cancel_rematch_request / get_rematch_state (client RPCs)
--   * create_rematch_match(...)                      (internal: builds the new lobby)
--   * finalize_match_if_ready                        (REPLACED: migration 009 logic + forfeit branch + reward)
--
-- Preserves: SECURITY DEFINER + SET search_path = '', auth.uid() identity, row locking
-- (matches row first), the Final Score rule from migration 009, existing RLS and Realtime policies.
-- Does NOT touch room creation/joining/readiness/countdown functions or existing policies.

-------------------------------------------------------------------------------
-- 1. Schema additions
-------------------------------------------------------------------------------
ALTER TABLE public.match_players ADD COLUMN IF NOT EXISTS forfeited_at TIMESTAMPTZ;

-- Points ledger: append-only, written only by SECURITY DEFINER functions.
CREATE TABLE IF NOT EXISTS public.point_transactions (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id    UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    match_id   UUID REFERENCES public.matches(id) ON DELETE SET NULL,
    reason     TEXT NOT NULL CHECK (reason IN ('opponent_forfeited')),
    points     INT  NOT NULL CHECK (points > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Idempotency: at most one reward of a given reason per match.
    CONSTRAINT point_transactions_match_reason_key UNIQUE (match_id, reason)
);
CREATE INDEX IF NOT EXISTS idx_point_transactions_user ON public.point_transactions(user_id);

ALTER TABLE public.point_transactions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.point_transactions FROM anon, authenticated;
GRANT SELECT ON public.point_transactions TO authenticated;

DROP POLICY IF EXISTS "Users can read their own point transactions" ON public.point_transactions;
CREATE POLICY "Users can read their own point transactions" ON public.point_transactions
    FOR SELECT TO authenticated
    USING (user_id = auth.uid());
-- No INSERT/UPDATE/DELETE policies or grants: only SECURITY DEFINER functions write.

-- Rematch requests: no direct client access at all; everything goes through RPCs.
CREATE TABLE IF NOT EXISTS public.rematch_requests (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    original_match_id   UUID NOT NULL REFERENCES public.matches(id) ON DELETE CASCADE,
    requester_player_id UUID NOT NULL REFERENCES public.match_players(id) ON DELETE CASCADE,
    recipient_player_id UUID NOT NULL REFERENCES public.match_players(id) ON DELETE CASCADE,
    status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'accepted', 'declined', 'cancelled', 'expired')),
    new_match_id        UUID REFERENCES public.matches(id) ON DELETE SET NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at          TIMESTAMPTZ NOT NULL,
    responded_at        TIMESTAMPTZ,
    CONSTRAINT rematch_one_per_original_match UNIQUE (original_match_id),
    CONSTRAINT rematch_distinct_players CHECK (requester_player_id <> recipient_player_id)
);

ALTER TABLE public.rematch_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rematch_requests FROM anon, authenticated;


-------------------------------------------------------------------------------
-- 2. finalize_match_if_ready: migration 009 logic + explicit-forfeit branch
-------------------------------------------------------------------------------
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
    v_f_id UUID;
    v_f_user UUID;
    v_f_guest UUID;
    v_w_id UUID;
    v_w_user UUID;
    v_w_guest UUID;
BEGIN
    -- Callers hold the matches row lock.
    SELECT status INTO v_match_status FROM public.matches WHERE id = p_match_id;

    IF v_match_status IS NULL OR v_match_status NOT IN ('active', 'countdown') THEN
        RETURN;
    END IF;

    ---------------------------------------------------------------------------
    -- Explicit forfeit: the opponent wins immediately, no second result needed.
    ---------------------------------------------------------------------------
    SELECT id, user_id, guest_id INTO v_f_id, v_f_user, v_f_guest
    FROM public.match_players
    WHERE match_id = p_match_id AND forfeited_at IS NOT NULL AND left_at IS NULL
    ORDER BY forfeited_at
    LIMIT 1;

    IF v_f_id IS NOT NULL THEN
        SELECT id, user_id, guest_id INTO v_w_id, v_w_user, v_w_guest
        FROM public.match_players
        WHERE match_id = p_match_id AND id <> v_f_id AND left_at IS NULL
        ORDER BY player_slot
        LIMIT 1;

        IF v_w_id IS NULL THEN
            -- Nobody remains to win.
            UPDATE public.matches
            SET status = 'cancelled', winner_player_id = NULL, ended_at = now()
            WHERE id = p_match_id;
            RETURN;
        END IF;

        UPDATE public.matches
        SET status = 'completed', winner_player_id = v_w_id, ended_at = now()
        WHERE id = p_match_id AND status IN ('active', 'countdown');

        -- Award only on the transition itself, and only for two genuine registered users.
        IF FOUND THEN
            IF v_w_user IS NOT NULL AND v_w_guest IS NULL
               AND v_f_user IS NOT NULL AND v_f_guest IS NULL
               AND (
                    SELECT count(*) FROM auth.users u
                    WHERE u.id IN (v_w_user, v_f_user)
                      AND COALESCE(u.is_anonymous, false) = false
               ) = 2
            THEN
                INSERT INTO public.point_transactions (user_id, match_id, reason, points)
                VALUES (v_w_user, p_match_id, 'opponent_forfeited', 20)
                ON CONFLICT (match_id, reason) DO NOTHING;
            END IF;
        END IF;
        RETURN;
    END IF;

    ---------------------------------------------------------------------------
    -- Normal completion (unchanged from migration 009)
    ---------------------------------------------------------------------------
    SELECT count(*), count(finished_at) INTO v_player_count, v_finished_count
    FROM public.match_players
    WHERE match_id = p_match_id AND left_at IS NULL;

    IF v_player_count = 0 THEN
        UPDATE public.matches
        SET status = 'cancelled', winner_player_id = NULL, ended_at = now()
        WHERE id = p_match_id;
        RETURN;
    END IF;

    IF v_finished_count < v_player_count THEN
        RETURN;
    END IF;

    SELECT * INTO v_p1 FROM public.match_players
    WHERE match_id = p_match_id AND player_slot = 1 AND left_at IS NULL;

    SELECT * INTO v_p2 FROM public.match_players
    WHERE match_id = p_match_id AND player_slot = 2 AND left_at IS NULL;

    IF v_p1.id IS NOT NULL AND v_p2.id IS NOT NULL THEN
        IF v_p1.final_wpm IS NULL OR v_p1.final_accuracy IS NULL
           OR v_p2.final_wpm IS NULL OR v_p2.final_accuracy IS NULL THEN
            RAISE WARNING 'finalize_match_if_ready: match % has finished players with missing metrics; not finalizing.', p_match_id;
            RETURN;
        END IF;

        v_p1_score := ROUND((v_p1.final_wpm * (v_p1.final_accuracy / 100.0))::NUMERIC, 2);
        v_p2_score := ROUND((v_p2.final_wpm * (v_p2.final_accuracy / 100.0))::NUMERIC, 2);

        IF v_p1_score > v_p2_score THEN
            v_winner_id := v_p1.id;
        ELSIF v_p2_score > v_p1_score THEN
            v_winner_id := v_p2.id;
        ELSE
            v_winner_id := NULL;
        END IF;

    ELSIF v_p1.id IS NOT NULL THEN
        IF v_p1.final_wpm IS NULL OR v_p1.final_accuracy IS NULL THEN
            RETURN;
        END IF;
        v_winner_id := v_p1.id;

    ELSIF v_p2.id IS NOT NULL THEN
        IF v_p2.final_wpm IS NULL OR v_p2.final_accuracy IS NULL THEN
            RETURN;
        END IF;
        v_winner_id := v_p2.id;

    ELSE
        RAISE WARNING 'finalize_match_if_ready: match % has no active player in slot 1 or 2; not finalizing.', p_match_id;
        RETURN;
    END IF;

    UPDATE public.matches
    SET status = 'completed', winner_player_id = v_winner_id, ended_at = now()
    WHERE id = p_match_id AND status IN ('active', 'countdown');
END;
$$;
-- Internal function that now has reward side effects: callable only by other
-- SECURITY DEFINER functions (they run as the owner), not directly by API roles.
REVOKE ALL ON FUNCTION public.finalize_match_if_ready(UUID) FROM public, anon, authenticated;


-------------------------------------------------------------------------------
-- 3. forfeit_match: explicit Forfeit -> immediate server-side completion
-------------------------------------------------------------------------------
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

    IF v_match.status NOT IN ('active', 'countdown') THEN
        RAISE EXCEPTION 'Match is not in progress. Current status: %', v_match.status;
    END IF;

    IF v_match.started_at IS NULL OR now() < v_match.started_at THEN
        RAISE EXCEPTION 'Match has not started yet.';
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


-------------------------------------------------------------------------------
-- 4. Rematch: internal builder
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
    v_passage TEXT;
    v_new_id UUID;
    v_code TEXT;
    v_tries INT := 0;
BEGIN
    SELECT * INTO v_host FROM public.match_players WHERE id = p_host_player_id;
    SELECT * INTO v_joiner FROM public.match_players WHERE id = p_joiner_player_id;
    IF v_host.id IS NULL OR v_joiner.id IS NULL THEN
        RAISE EXCEPTION 'Rematch participants not found.';
    END IF;

    SELECT passage_key INTO v_orig_passage FROM public.matches WHERE id = p_original_match_id;

    -- Same fresh passage for both players (different from the last one when possible).
    SELECT k INTO v_passage
    FROM unnest(ARRAY['PASSAGE 01','PASSAGE 02','PASSAGE 03','PASSAGE 04','PASSAGE 05',
                      'PASSAGE 06','PASSAGE 07','PASSAGE 08','PASSAGE 09','PASSAGE 10']) AS k
    WHERE k IS DISTINCT FROM v_orig_passage
    ORDER BY random()
    LIMIT 1;

    LOOP
        v_code := lpad(floor(random() * 10000)::text, 4, '0');
        BEGIN
            INSERT INTO public.matches (room_code, created_by_user_id, mode, status, passage_key)
            VALUES (v_code, v_host.user_id, '1v1', 'waiting', v_passage)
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


-------------------------------------------------------------------------------
-- 5. request_rematch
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

    SELECT id INTO v_opp_id
    FROM public.match_players
    WHERE match_id = p_match_id AND id <> v_me_id AND left_at IS NULL
    ORDER BY player_slot
    LIMIT 1;
    IF v_opp_id IS NULL THEN RAISE EXCEPTION 'Your opponent has left this match.'; END IF;

    SELECT * INTO v_req FROM public.rematch_requests WHERE original_match_id = p_match_id FOR UPDATE;

    IF FOUND THEN
        v_req_status := v_req.status;
        IF v_req_status = 'pending' AND v_req.expires_at <= now() THEN
            UPDATE public.rematch_requests SET status = 'expired', responded_at = now() WHERE id = v_req.id;
            v_req_status := 'expired';
        END IF;

        IF v_req_status = 'accepted' THEN
            RETURN json_build_object('status', 'accepted', 'request_id', v_req.id, 'new_match_id', v_req.new_match_id);
        END IF;

        IF v_req_status = 'pending' THEN
            IF v_req.requester_player_id = v_me_id THEN
                -- Repeated click: idempotent.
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
-- 6. respond_rematch (accept / decline) - recipient only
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
BEGIN
    v_uid := auth.uid();
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
    IF p_accept IS NULL THEN RAISE EXCEPTION 'Response required.'; END IF;

    SELECT original_match_id INTO v_orig FROM public.rematch_requests WHERE id = p_request_id;
    IF v_orig IS NULL THEN RAISE EXCEPTION 'Rematch request not found.'; END IF;

    -- Same lock order as request_rematch: matches row, then request row.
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

    -- Already resolved: idempotent, report the stored outcome unchanged.
    IF v_req.status <> 'pending' THEN
        RETURN json_build_object('status', v_req.status, 'request_id', v_req.id, 'new_match_id', v_req.new_match_id);
    END IF;

    IF NOT p_accept THEN
        UPDATE public.rematch_requests SET status = 'declined', responded_at = now() WHERE id = v_req.id;
        RETURN json_build_object('status', 'declined', 'request_id', v_req.id);
    END IF;

    -- The requester must still be present.
    IF NOT EXISTS (
        SELECT 1 FROM public.match_players WHERE id = v_req.requester_player_id AND left_at IS NULL
    ) THEN
        UPDATE public.rematch_requests SET status = 'cancelled', responded_at = now() WHERE id = v_req.id;
        RETURN json_build_object('status', 'cancelled', 'request_id', v_req.id);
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
-- 7. cancel_rematch_request - requester withdraws a pending request
-------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.cancel_rematch_request(p_match_id UUID)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_uid UUID;
    v_locked UUID;
    v_me_id UUID;
    v_req RECORD;
BEGIN
    v_uid := auth.uid();
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;

    SELECT id INTO v_locked FROM public.matches WHERE id = p_match_id FOR UPDATE;
    IF v_locked IS NULL THEN RAISE EXCEPTION 'Match not found.'; END IF;

    SELECT id INTO v_me_id
    FROM public.match_players
    WHERE match_id = p_match_id
      AND ((user_id = v_uid AND guest_id IS NULL) OR (guest_id = v_uid AND user_id IS NULL));
    -- (left_at is not filtered: a player leaving the results screen may already be marked left)

    SELECT * INTO v_req FROM public.rematch_requests WHERE original_match_id = p_match_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN json_build_object('status', 'none');
    END IF;

    IF v_req.status = 'pending' AND v_me_id IS NOT NULL AND v_req.requester_player_id = v_me_id THEN
        UPDATE public.rematch_requests SET status = 'cancelled', responded_at = now() WHERE id = v_req.id;
        RETURN json_build_object('status', 'cancelled', 'request_id', v_req.id);
    END IF;

    RETURN json_build_object('status', v_req.status, 'request_id', v_req.id);
END;
$$;
REVOKE ALL ON FUNCTION public.cancel_rematch_request(UUID) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.cancel_rematch_request(UUID) TO authenticated;


-------------------------------------------------------------------------------
-- 8. get_rematch_state - read the persisted request (refresh / poll / reconnect safe)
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
BEGIN
    v_uid := auth.uid();
    IF v_uid IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;

    SELECT id INTO v_me_id
    FROM public.match_players
    WHERE match_id = p_match_id
      AND ((user_id = v_uid AND guest_id IS NULL) OR (guest_id = v_uid AND user_id IS NULL))
      AND left_at IS NULL;
    IF v_me_id IS NULL THEN RAISE EXCEPTION 'Not an active participant.'; END IF;

    SELECT * INTO v_req FROM public.rematch_requests WHERE original_match_id = p_match_id;
    IF NOT FOUND THEN
        RETURN json_build_object('status', 'none');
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
        'expires_at', v_req.expires_at
    );
END;
$$;
REVOKE ALL ON FUNCTION public.get_rematch_state(UUID) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.get_rematch_state(UUID) TO authenticated;
