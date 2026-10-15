-- 20260907000017_avatars.sql
-- Shows each registered user's chosen DiceBear avatar (style + seed) wherever other players are
-- displayed. The choice itself is stored in Supabase Auth user_metadata (avatar_style,
-- avatar_seed) — the same mechanism as `username` — so NO new table is needed.
--
-- Other users' user_metadata is not readable by clients, so the existing SECURITY DEFINER RPCs
-- that already expose username/Player ID additionally return the avatar fields. Values are
-- validated here (slug / short seed) so they are safe to place into an image URL.
-- Guests (is_anonymous) and users without a choice return NULL; the client then renders a
-- stable default avatar.
--
-- Changed: friends_search, friends_overview, friends_leaderboard (return columns extended; they
-- are dropped and recreated with identical logic + grants), _team_state_json (extra JSON keys).
-- Added: get_match_avatars (1v1 participants only).

-- Safe avatar accessors ------------------------------------------------------
CREATE OR REPLACE FUNCTION public._avatar_style(p_meta JSONB)
RETURNS TEXT
LANGUAGE sql IMMUTABLE
SET search_path = ''
AS $$
    SELECT CASE WHEN (p_meta ->> 'avatar_style') ~ '^[a-z0-9-]{1,40}$'
                THEN p_meta ->> 'avatar_style' END;
$$;

CREATE OR REPLACE FUNCTION public._avatar_seed(p_meta JSONB)
RETURNS TEXT
LANGUAGE sql IMMUTABLE
SET search_path = ''
AS $$
    SELECT CASE WHEN length(p_meta ->> 'avatar_seed') BETWEEN 1 AND 64
                THEN p_meta ->> 'avatar_seed' END;
$$;

REVOKE ALL ON FUNCTION public._avatar_style(JSONB) FROM public, anon, authenticated;
REVOKE ALL ON FUNCTION public._avatar_seed(JSONB)  FROM public, anon, authenticated;

-- Friends --------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.friends_search(TEXT);
DROP FUNCTION IF EXISTS public.friends_overview();
DROP FUNCTION IF EXISTS public.friends_leaderboard();

CREATE OR REPLACE FUNCTION public.friends_search(p_code TEXT)
RETURNS TABLE (code TEXT, username TEXT, relation TEXT, request_id UUID, avatar_style TEXT, avatar_seed TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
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
        RETURN;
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
           v_f.id,
           public._avatar_style(u.raw_user_meta_data),
           public._avatar_seed(u.raw_user_meta_data)
      FROM auth.users u WHERE u.id = v_target;
END;
$$;

CREATE OR REPLACE FUNCTION public.friends_overview()
RETURNS TABLE (id UUID, kind TEXT, code TEXT, username TEXT, since TIMESTAMPTZ, avatar_style TEXT, avatar_seed TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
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
           COALESCE(f.responded_at, f.created_at),
           public._avatar_style(u.raw_user_meta_data),
           public._avatar_seed(u.raw_user_meta_data)
      FROM public.friendships f
      JOIN auth.users u
        ON u.id = CASE WHEN f.requester_id = v_uid THEN f.addressee_id ELSE f.requester_id END
      LEFT JOIN public.player_codes pc ON pc.user_id = u.id
     WHERE f.requester_id = v_uid OR f.addressee_id = v_uid
     ORDER BY 5 DESC;
END;
$$;

CREATE OR REPLACE FUNCTION public.friends_leaderboard()
RETURNS TABLE (rank BIGINT, code TEXT, username TEXT, points BIGINT, is_me BOOLEAN, avatar_style TEXT, avatar_seed TEXT)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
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
           (t.uid = v_uid),
           public._avatar_style(u.raw_user_meta_data),
           public._avatar_seed(u.raw_user_meta_data)
      FROM totals t
      JOIN auth.users u ON u.id = t.uid
      LEFT JOIN public.player_codes pc ON pc.user_id = t.uid
     ORDER BY 1;
END;
$$;

REVOKE ALL ON FUNCTION public.friends_search(TEXT)  FROM public, anon;
REVOKE ALL ON FUNCTION public.friends_overview()    FROM public, anon;
REVOKE ALL ON FUNCTION public.friends_leaderboard() FROM public, anon;
GRANT EXECUTE ON FUNCTION public.friends_search(TEXT)  TO authenticated;
GRANT EXECUTE ON FUNCTION public.friends_overview()    TO authenticated;
GRANT EXECUTE ON FUNCTION public.friends_leaderboard() TO authenticated;

-- Team battles: add avatar keys to each player in the state JSON ---------------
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
            'capacity', (SELECT count(*) FROM public._team_seats(v_m.mode))
        ),
        'players', v_players,
        'swaps', v_swaps,
        'me', v_me,
        'server_now', now()
    );
END;
$$;
REVOKE ALL ON FUNCTION public._team_state_json(UUID, UUID) FROM public, anon, authenticated;

-- 1v1: avatars of the participants of one match (participants only) -----------
CREATE OR REPLACE FUNCTION public.get_match_avatars(p_match_id UUID)
RETURNS TABLE (player_id UUID, avatar_style TEXT, avatar_seed TEXT)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF auth.uid() IS NULL THEN RAISE EXCEPTION 'Not authenticated'; END IF;
    IF NOT EXISTS (
        SELECT 1 FROM public.match_players
         WHERE match_id = p_match_id AND (user_id = auth.uid() OR guest_id = auth.uid())
    ) THEN
        RAISE EXCEPTION 'You are not a participant in this match.';
    END IF;

    RETURN QUERY
    SELECT mp.id,
           public._avatar_style(u.raw_user_meta_data),
           public._avatar_seed(u.raw_user_meta_data)
      FROM public.match_players mp
      LEFT JOIN auth.users u ON u.id = mp.user_id
     WHERE mp.match_id = p_match_id;
END;
$$;
REVOKE ALL ON FUNCTION public.get_match_avatars(UUID) FROM public, anon;
GRANT EXECUTE ON FUNCTION public.get_match_avatars(UUID) TO authenticated;

NOTIFY pgrst, 'reload schema';
