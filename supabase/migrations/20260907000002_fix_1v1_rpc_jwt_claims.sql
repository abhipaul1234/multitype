-- Repair Prompt 4 RPCs already deployed from the previous migration.
--
-- Supabase exposes the authenticated request identity through auth.uid() and
-- auth.jwt(). The original functions read request.jwt.claim.* directly, which
-- is not populated in this project's PostgREST request context even though a
-- valid browser session/JWT reaches Supabase. Recompile each existing function
-- with the supported helpers while preserving its SECURITY DEFINER, grants,
-- validation, and RLS architecture.

DO $$
DECLARE
    v_function REGPROCEDURE;
    v_definition TEXT;
BEGIN
    FOREACH v_function IN ARRAY ARRAY[
        'public.is_match_participant(uuid)'::regprocedure,
        'public.create_1v1_room(text,text)'::regprocedure,
        'public.join_1v1_room(text,text)'::regprocedure,
        'public.set_player_ready(uuid,boolean)'::regprocedure,
        'public.leave_1v1_room(uuid)'::regprocedure,
        'public.lobby_heartbeat(uuid)'::regprocedure,
        'public.cleanup_stale_players(uuid)'::regprocedure
    ]
    LOOP
        SELECT pg_get_functiondef(v_function) INTO v_definition;

        v_definition := replace(
            v_definition,
            '(current_setting(''request.jwt.claim.sub'', true))::uuid',
            'auth.uid()'
        );
        v_definition := replace(
            v_definition,
            '(current_setting(''request.jwt.claim.is_anonymous'', true))::boolean',
            '(auth.jwt() ->> ''is_anonymous'')::boolean'
        );

        EXECUTE v_definition;
    END LOOP;
END
$$;
