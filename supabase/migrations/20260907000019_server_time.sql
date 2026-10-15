-- Migration 019: server clock for client countdown correction
--
-- The 1v1 countdown / match timer compared the server-set `started_at` with the browser's own
-- clock, so a device whose clock was a few seconds off saw a shifted countdown (observed: it began at 7).
-- Clients now measure their offset to this function (round-trip midpoint) and apply it.
-- Read-only, returns no data except the current time. Idempotent.

CREATE OR REPLACE FUNCTION public.get_server_time()
RETURNS timestamptz
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
    SELECT clock_timestamp();
$$;

-- Migration 018 made new functions private by default, so grant explicitly (signed-in users and guests).
REVOKE ALL ON FUNCTION public.get_server_time() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_server_time() TO authenticated;

NOTIFY pgrst, 'reload schema';
