-- 20260907000015_friends_leaderboard.sql
-- Friends (requests / friendships) and the private friends-only leaderboard.
-- Numbered 015 on purpose: 014 is reserved for the pending security-hardening migration.
-- Requires 010 (point_transactions) and 012 (player_codes). Does not touch existing tables,
-- policies or functions, and never writes to point_transactions.
--
-- Identity stays the Auth UUID internally; the public 4-digit Player ID (player_codes.code)
-- is the only identifier the client ever sees. All access is through SECURITY DEFINER RPCs
-- that require a registered (non-anonymous) caller.

CREATE TABLE IF NOT EXISTS public.friendships (
    id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    requester_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    addressee_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted')),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    responded_at TIMESTAMPTZ,
    CONSTRAINT friendships_no_self CHECK (requester_id <> addressee_id)
);

-- One row per unordered pair: blocks duplicate requests/friendships in either direction.
CREATE UNIQUE INDEX IF NOT EXISTS friendships_pair_key
    ON public.friendships (LEAST(requester_id, addressee_id), GREATEST(requester_id, addressee_id));
CREATE INDEX IF NOT EXISTS idx_friendships_addressee ON public.friendships(addressee_id);
CREATE INDEX IF NOT EXISTS idx_friendships_requester ON public.friendships(requester_id);

ALTER TABLE public.friendships ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.friendships FROM anon, authenticated;
-- No policies / grants: read and written only through the RPCs below.

-- Internal: caller id, must be a registered (non-anonymous) user.
CREATE OR REPLACE FUNCTION public._friends_caller()
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_uid UUID := auth.uid();
BEGIN
    IF v_uid IS NULL THEN
        RAISE EXCEPTION 'Not authenticated';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = v_uid AND is_anonymous = false) THEN
        RAISE EXCEPTION 'Only registered players can use friends';
    END IF;
    RETURN v_uid;
END;
$$;
REVOKE ALL ON FUNCTION public._friends_caller() FROM public, anon, authenticated;

-- Search by Player ID. Returns only code, username and relation (no UUID / email).
CREATE OR REPLACE FUNCTION public.friends_search(p_code TEXT)
RETURNS TABLE (code TEXT, username TEXT, relation TEXT, request_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_uid    UUID := public._friends_caller();
    v_target UUID;
    v_f      public.friendships%ROWTYPE;
BEGIN
    IF p_code IS NULL OR p_code !~ '^[0-9]{4}$' THEN
        RAISE EXCEPTION 'Enter a 4-digit Player ID';
    END IF;

    SELECT pc.user_id INTO v_target FROM public.player_codes pc WHERE pc.code = p_code;
    IF v_target IS NULL OR NOT EXISTS (
        SELECT 1 FROM auth.users u WHERE u.id = v_target AND u.is_anonymous = false
    ) THEN
        RETURN; -- no result
    END IF;

    SELECT * INTO v_f FROM public.friendships f
     WHERE LEAST(f.requester_id, f.addressee_id) = LEAST(v_uid, v_target)
       AND GREATEST(f.requester_id, f.addressee_id) = GREATEST(v_uid, v_target);

    RETURN QUERY
    SELECT p_code,
           COALESCE(NULLIF(u.raw_user_meta_data->>'username', ''), 'Player ' || p_code),
           CASE
               WHEN v_target = v_uid THEN 'self'
               WHEN v_f.id IS NULL THEN 'none'
               WHEN v_f.status = 'accepted' THEN 'friends'
               WHEN v_f.requester_id = v_uid THEN 'outgoing'
               ELSE 'incoming'
           END,
           v_f.id
      FROM auth.users u WHERE u.id = v_target;
END;
$$;

CREATE OR REPLACE FUNCTION public.friends_send_request(p_code TEXT)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_uid    UUID := public._friends_caller();
    v_target UUID;
    v_f      public.friendships%ROWTYPE;
BEGIN
    IF p_code IS NULL OR p_code !~ '^[0-9]{4}$' THEN
        RAISE EXCEPTION 'Enter a 4-digit Player ID';
    END IF;

    SELECT pc.user_id INTO v_target FROM public.player_codes pc WHERE pc.code = p_code;
    IF v_target IS NULL OR NOT EXISTS (
        SELECT 1 FROM auth.users u WHERE u.id = v_target AND u.is_anonymous = false
    ) THEN
        RAISE EXCEPTION 'Player not found';
    END IF;
    IF v_target = v_uid THEN
        RAISE EXCEPTION 'You cannot add yourself';
    END IF;

    -- Serialise concurrent requests between the same pair.
    PERFORM pg_advisory_xact_lock(hashtextextended(LEAST(v_uid, v_target)::text || GREATEST(v_uid, v_target)::text, 0));

    SELECT * INTO v_f FROM public.friendships f
     WHERE LEAST(f.requester_id, f.addressee_id) = LEAST(v_uid, v_target)
       AND GREATEST(f.requester_id, f.addressee_id) = GREATEST(v_uid, v_target);

    IF v_f.id IS NOT NULL THEN
        IF v_f.status = 'accepted' THEN
            RETURN 'already_friends';
        ELSIF v_f.requester_id = v_uid THEN
            RETURN 'already_requested';
        ELSE
            -- They already asked us: sending a request back accepts it.
            UPDATE public.friendships SET status = 'accepted', responded_at = now() WHERE id = v_f.id;
            RETURN 'accepted';
        END IF;
    END IF;

    INSERT INTO public.friendships (requester_id, addressee_id) VALUES (v_uid, v_target);
    RETURN 'sent';
END;
$$;

CREATE OR REPLACE FUNCTION public.friends_respond(p_request_id UUID, p_accept BOOLEAN)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_uid UUID := public._friends_caller();
    v_f   public.friendships%ROWTYPE;
BEGIN
    SELECT * INTO v_f FROM public.friendships WHERE id = p_request_id FOR UPDATE;
    -- Only the addressee of a still-pending request may respond.
    IF v_f.id IS NULL OR v_f.addressee_id <> v_uid THEN
        RAISE EXCEPTION 'Request not found';
    END IF;
    IF v_f.status = 'accepted' THEN
        RETURN 'accepted'; -- idempotent
    END IF;

    IF p_accept THEN
        UPDATE public.friendships SET status = 'accepted', responded_at = now() WHERE id = v_f.id;
        RETURN 'accepted';
    END IF;
    DELETE FROM public.friendships WHERE id = v_f.id;
    RETURN 'declined';
END;
$$;

-- Cancel an outgoing pending request.
CREATE OR REPLACE FUNCTION public.friends_cancel(p_request_id UUID)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_uid UUID := public._friends_caller();
BEGIN
    DELETE FROM public.friendships
     WHERE id = p_request_id AND requester_id = v_uid AND status = 'pending';
    RETURN 'cancelled';
END;
$$;

-- Remove an accepted friendship (either side).
CREATE OR REPLACE FUNCTION public.friends_remove(p_friendship_id UUID)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_uid UUID := public._friends_caller();
BEGIN
    DELETE FROM public.friendships
     WHERE id = p_friendship_id AND status = 'accepted'
       AND (requester_id = v_uid OR addressee_id = v_uid);
    RETURN 'removed';
END;
$$;

-- Friends, incoming and outgoing requests for the caller (no UUIDs / emails).
CREATE OR REPLACE FUNCTION public.friends_overview()
RETURNS TABLE (id UUID, kind TEXT, code TEXT, username TEXT, since TIMESTAMPTZ)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_uid UUID := public._friends_caller();
BEGIN
    RETURN QUERY
    SELECT f.id,
           CASE
               WHEN f.status = 'accepted' THEN 'friend'
               WHEN f.addressee_id = v_uid THEN 'incoming'
               ELSE 'outgoing'
           END,
           pc.code::TEXT,
           COALESCE(NULLIF(u.raw_user_meta_data->>'username', ''), 'Player ' || COALESCE(pc.code, '----')),
           COALESCE(f.responded_at, f.created_at)
      FROM public.friendships f
      JOIN auth.users u
        ON u.id = CASE WHEN f.requester_id = v_uid THEN f.addressee_id ELSE f.requester_id END
      LEFT JOIN public.player_codes pc ON pc.user_id = u.id
     WHERE f.requester_id = v_uid OR f.addressee_id = v_uid
     ORDER BY 5 DESC;
END;
$$;

-- Private leaderboard: the caller + accepted friends only. Points come from the existing
-- ledger (point_transactions); nothing is written. Ties: points DESC, then Player ID ASC.
CREATE OR REPLACE FUNCTION public.friends_leaderboard()
RETURNS TABLE (rank BIGINT, code TEXT, username TEXT, points BIGINT, is_me BOOLEAN)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_uid UUID := public._friends_caller();
BEGIN
    RETURN QUERY
    WITH members AS (
        SELECT v_uid AS uid
        UNION
        SELECT CASE WHEN f.requester_id = v_uid THEN f.addressee_id ELSE f.requester_id END
          FROM public.friendships f
         WHERE f.status = 'accepted' AND (f.requester_id = v_uid OR f.addressee_id = v_uid)
    ),
    totals AS (
        SELECT m.uid,
               COALESCE((SELECT SUM(pt.points) FROM public.point_transactions pt WHERE pt.user_id = m.uid), 0)::BIGINT AS pts
          FROM members m
    )
    SELECT ROW_NUMBER() OVER (ORDER BY t.pts DESC, pc.code ASC NULLS LAST, t.uid ASC)::BIGINT,
           pc.code::TEXT,
           COALESCE(NULLIF(u.raw_user_meta_data->>'username', ''), 'Player ' || COALESCE(pc.code, '----')),
           t.pts,
           (t.uid = v_uid)
      FROM totals t
      JOIN auth.users u ON u.id = t.uid
      LEFT JOIN public.player_codes pc ON pc.user_id = t.uid
     ORDER BY 1;
END;
$$;

REVOKE ALL ON FUNCTION public.friends_search(TEXT)            FROM public, anon;
REVOKE ALL ON FUNCTION public.friends_send_request(TEXT)      FROM public, anon;
REVOKE ALL ON FUNCTION public.friends_respond(UUID, BOOLEAN)  FROM public, anon;
REVOKE ALL ON FUNCTION public.friends_cancel(UUID)            FROM public, anon;
REVOKE ALL ON FUNCTION public.friends_remove(UUID)            FROM public, anon;
REVOKE ALL ON FUNCTION public.friends_overview()              FROM public, anon;
REVOKE ALL ON FUNCTION public.friends_leaderboard()           FROM public, anon;
GRANT EXECUTE ON FUNCTION public.friends_search(TEXT)           TO authenticated;
GRANT EXECUTE ON FUNCTION public.friends_send_request(TEXT)     TO authenticated;
GRANT EXECUTE ON FUNCTION public.friends_respond(UUID, BOOLEAN) TO authenticated;
GRANT EXECUTE ON FUNCTION public.friends_cancel(UUID)           TO authenticated;
GRANT EXECUTE ON FUNCTION public.friends_remove(UUID)           TO authenticated;
GRANT EXECUTE ON FUNCTION public.friends_overview()             TO authenticated;
GRANT EXECUTE ON FUNCTION public.friends_leaderboard()          TO authenticated;

NOTIFY pgrst, 'reload schema';
