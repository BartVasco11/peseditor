-- Restore the full table privileges for API roles at the user's request.
-- The canonical-to-compatibility mirror trigger remains enabled.
GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
ON TABLE public.players
TO anon, authenticated, service_role;
