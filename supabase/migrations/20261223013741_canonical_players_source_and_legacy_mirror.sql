-- public.pes is the sole canonical player source.
-- Preserve the former public.players rows for audit/rollback before turning it into a mirror.
CREATE TABLE IF NOT EXISTS private.players_legacy_snapshot_20261223 AS
SELECT * FROM public.players WHERE false;

INSERT INTO private.players_legacy_snapshot_20261223
SELECT * FROM public.players
WHERE NOT EXISTS (SELECT 1 FROM private.players_legacy_snapshot_20261223 LIMIT 1);

COMMENT ON TABLE private.players_legacy_snapshot_20261223 IS
  'Read-only archival snapshot of the former public.players mirror before canonical synchronization was enforced on 2026-12-23. Not an active player source.';

CREATE OR REPLACE FUNCTION private.sync_players_compatibility_mirror()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM public.players WHERE player_id = OLD.id::text;
    RETURN OLD;
  END IF;

  INSERT INTO public.players (
    player_id, name, nationality, club, position, age, raw_data
  ) VALUES (
    NEW.id::text,
    NEW."Name",
    NEW."Nationality",
    NEW."Teams",
    NEW."Reg. Pos.",
    NEW."Age",
    to_jsonb(NEW)
  )
  ON CONFLICT (player_id) DO UPDATE SET
    name = EXCLUDED.name,
    nationality = EXCLUDED.nationality,
    club = EXCLUDED.club,
    position = EXCLUDED.position,
    age = EXCLUDED.age,
    raw_data = EXCLUDED.raw_data;

  RETURN NEW;
END;
$function$;

ALTER FUNCTION private.sync_players_compatibility_mirror() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.sync_players_compatibility_mirror()
  FROM PUBLIC, anon, authenticated, service_role;
INSERT INTO public.players (player_id, name, nationality, club, position, age, raw_data)
SELECT p.id::text, p."Name", p."Nationality", p."Teams", p."Reg. Pos.", p."Age", to_jsonb(p)
FROM public.pes AS p
ON CONFLICT (player_id) DO UPDATE SET
  name = EXCLUDED.name, nationality = EXCLUDED.nationality,
  club = EXCLUDED.club, position = EXCLUDED.position,
  age = EXCLUDED.age, raw_data = EXCLUDED.raw_data;
DELETE FROM public.players AS legacy
WHERE NOT EXISTS (SELECT 1 FROM public.pes AS canonical WHERE canonical.id::text = legacy.player_id);
DROP TRIGGER IF EXISTS sync_players_compatibility_mirror ON public.pes;
CREATE TRIGGER sync_players_compatibility_mirror
AFTER INSERT OR UPDATE OR DELETE ON public.pes
FOR EACH ROW EXECUTE FUNCTION private.sync_players_compatibility_mirror();
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON TABLE public.players FROM anon, authenticated, service_role;
GRANT SELECT ON TABLE public.players TO anon, authenticated, service_role;
COMMENT ON TABLE public.pes IS
  'Canonical PES CRUD player database. PES DT04 Sync updates this table from the latest PESUE13 dt04.img; public.players is a read-only compatibility mirror.';
COMMENT ON TABLE public.players IS
  'Read-only compatibility mirror of public.pes. Do not write directly; changes are propagated transactionally from public.pes by a private trigger. Canonical source: public.pes.';
COMMENT ON FUNCTION private.sync_players_compatibility_mirror() IS
  'Maintains public.players as a transactionally synchronized, read-only compatibility mirror of canonical public.pes.';
