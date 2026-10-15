-- Migration: Fix Match Active State Transition
-- Description: Adds an RPC to safely transition a match from 'countdown' to 'active' on the server.

CREATE OR REPLACE FUNCTION public.set_match_active(p_match_id UUID)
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

    -- Update match status from countdown to active
    -- Only allow if we are at or past the started_at timestamp (with a small grace period for clock skew)
    UPDATE public.matches
    SET status = 'active'
    WHERE id = p_match_id 
      AND status = 'countdown'
      AND started_at <= now() + interval '5 seconds';
END;
$$;

REVOKE EXECUTE ON FUNCTION public.set_match_active(UUID) FROM public;
REVOKE EXECUTE ON FUNCTION public.set_match_active(UUID) FROM anon;
GRANT EXECUTE ON FUNCTION public.set_match_active(UUID) TO authenticated;
