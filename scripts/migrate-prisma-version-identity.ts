import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import postgres from 'postgres';

type JsonObject = Record<string, unknown>;

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const entries = Object.entries(value as JsonObject).sort(([a], [b]) => a.localeCompare(b));
  return '{' + entries.map(([key, item]) => JSON.stringify(key) + ':' + stableStringify(item)).join(',') + '}';
}

function stableEntityId(type: 'player' | 'staff', value: string) {
  const prefix = type === 'player' ? 'pe' : 'se';
  return prefix + '_' + createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function stableVersionId(type: 'player' | 'staff', value: string) {
  const prefix = type === 'player' ? 'pv' : 'sv';
  return prefix + '_' + createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function asObject(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

function isEntityId(value: unknown, prefix: 'pe_' | 'se_') {
  return typeof value === 'string' && value.startsWith(prefix);
}

function fingerprint(raw: JsonObject, row: JsonObject) {
  return stableStringify({
    sourceGame: raw.sourceGame ?? row.source_game ?? null,
    versionLabel: raw.versionLabel ?? row.version_label ?? null,
    sourceSeason: raw.sourceSeason ?? row.source_season ?? null,
    attributes: raw.attributes ?? {},
    age: raw.age ?? row.age ?? null,
    ageRange: raw.ageRange ?? null,
    heightCm: raw.heightCm ?? row.height_cm ?? null,
    weightKg: raw.weightKg ?? row.weight_kg ?? null,
    rawRecord: asObject(raw.rawRecord),
  });
}

async function main() {
const dsn = process.env.PES_PRISMA_DATABASE_URL;
if (!dsn) throw new Error('PES_PRISMA_DATABASE_URL is required.');

const dryRun = process.argv.includes('--dry-run');
const sql = postgres(dsn, { max: 1, prepare: false, idle_timeout: 10, connect_timeout: 15 });

try {
  const playerRows = await sql.unsafe(
    "SELECT version_id, source_id, source_player_id, canonical_player_id, source_name, nationality, source_game, version_label, source_season, age, height_cm, weight_kg, raw_record, content_hash FROM pes_ingestion.player_version ORDER BY source_id, source_name, version_id",
  ) as JsonObject[];
  const staffRows = await sql.unsafe(
    "SELECT version_id, source_id, canonical_staff_id, source_name, source_role, source_team, source_season, version_label, raw_record, content_hash FROM pes_ingestion.staff_version ORDER BY source_id, source_name, version_id",
  ) as JsonObject[];
  const entityRows = await sql.unsafe(
    "SELECT entity_id, entity_type, display_name, nationality, canonical_entity_id, source_id, raw_record, content_hash FROM pes_ingestion.person_entity",
  ) as JsonObject[];

  const backupStamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupPath = "D:\\Bart\\Programas Gerais\\IAs\\ChatGPT\\Cerebro_Futebolistico\\Staging\\prisma_version_identity_pre_migration_" + backupStamp + ".json";
  writeFileSync(backupPath, JSON.stringify({
    createdAt: new Date().toISOString(),
    playerRows,
    staffRows,
    personEntities: entityRows,
  }, null, 2), 'utf8');

  const entityById = new Map(entityRows.map((row) => [String(row.entity_id), row]));
  const entityByCanonical = new Map<string, JsonObject>();
  for (const row of entityRows) {
    if (row.canonical_entity_id == null) continue;
    const key = String(row.source_id) + '|' + String(row.entity_type) + '|' + String(row.canonical_entity_id);
    if (entityByCanonical.has(key)) throw new Error('Duplicate source/type/canonical entity exists before migration.');
    entityByCanonical.set(key, row);
  }

  const playerPlan: Array<{ row: JsonObject; entityId: string; versionId: string; raw: JsonObject }> = [];
  const staffPlan: Array<{ row: JsonObject; entityId: string; versionId: string; raw: JsonObject }> = [];
  const plannedVersionIds = new Set<string>();

  for (const row of playerRows) {
    const sourceId = String(row.source_id);
    const canonicalId = row.canonical_player_id == null ? null : String(row.canonical_player_id);
    const oldId = String(row.source_player_id ?? '');
    const byCanonical = canonicalId == null ? undefined : entityByCanonical.get(sourceId + '|player|' + canonicalId);
    const byId = isEntityId(oldId, 'pe_') ? entityById.get(oldId) : undefined;
    const byIdEntity = byId?.entity_type === 'player' && String(byId.source_id) === sourceId ? byId.entity_id : null;
    const preferredEntity = byCanonical?.entity_id ?? byIdEntity;
    const entityId = String(preferredEntity ?? (canonicalId ? stableEntityId('player', sourceId + ':player:canonical:' + canonicalId) :
      stableEntityId('player', sourceId + ':player:name:' + String(row.source_name ?? '') + '|nationality:' + String(row.nationality ?? ''))));
    const existingEntity = entityById.get(entityId);
    if (existingEntity?.canonical_entity_id != null && canonicalId != null && String(existingEntity.canonical_entity_id) !== canonicalId) {
      throw new Error('Existing player entity is linked to a different canonical ID: ' + entityId);
    }
    const raw = asObject(row.raw_record);
    raw.sourcePlayerId = entityId;
    if (canonicalId) raw['Id.'] = canonicalId;
    const versionId = stableVersionId('player', sourceId + ':' + entityId + ':' + fingerprint(raw, row));
    if (plannedVersionIds.has(versionId)) throw new Error('Duplicate planned player version ID.');
    plannedVersionIds.add(versionId);
    playerPlan.push({ row, entityId, versionId, raw });
  }

  for (const row of staffRows) {
    const sourceId = String(row.source_id);
    const canonicalId = row.canonical_staff_id == null ? null : String(row.canonical_staff_id);
    const raw = asObject(row.raw_record);
    const oldId = raw.sourceStaffId;
    const byCanonical = canonicalId == null ? undefined : entityByCanonical.get(sourceId + '|staff|' + canonicalId);
    const byId = isEntityId(oldId, 'se_') ? entityById.get(String(oldId)) : undefined;
    const byIdEntity = byId?.entity_type === 'staff' && String(byId.source_id) === sourceId ? byId.entity_id : null;
    const preferredEntity = byCanonical?.entity_id ?? byIdEntity;
    const entityId = String(preferredEntity ?? (canonicalId ? stableEntityId('staff', sourceId + ':staff:canonical:' + canonicalId) :
      stableEntityId('staff', sourceId + ':staff:name:' + String(row.source_name ?? '') + '|nationality:' + String(raw.nationality ?? '') + '|role:' + String(row.source_role ?? '') + '|team:' + String(row.source_team ?? ''))));
    const existingEntity = entityById.get(entityId);
    if (existingEntity?.canonical_entity_id != null && canonicalId != null && String(existingEntity.canonical_entity_id) !== canonicalId) {
      throw new Error('Existing staff entity is linked to a different canonical ID: ' + entityId);
    }
    raw.sourceStaffId = entityId;
    if (canonicalId) raw['Id.'] = canonicalId;
    const versionId = stableVersionId('staff', sourceId + ':' + entityId + ':' + fingerprint(raw, row));
    if (plannedVersionIds.has(versionId)) throw new Error('Duplicate planned staff version ID.');
    plannedVersionIds.add(versionId);
    staffPlan.push({ row, entityId, versionId, raw });
  }

  const existingVersionIds = new Set([...playerRows, ...staffRows].map((row) => String(row.version_id)));
  for (const item of [...playerPlan, ...staffPlan]) {
    const oldVersionId = String(item.row.version_id);
    if (existingVersionIds.has(item.versionId) && item.versionId !== oldVersionId) {
      throw new Error('Planned version ID collides with another existing version ID: ' + item.versionId);
    }
  }

  const plannedEntities = new Map<string, { type: string; sourceId: string; canonicalId: string | null }>();
  for (const item of playerPlan) {
    const key = item.entityId;
    const value = { type: 'player', sourceId: String(item.row.source_id), canonicalId: item.row.canonical_player_id == null ? null : String(item.row.canonical_player_id) };
    const prev = plannedEntities.get(key);
    if (prev && (prev.type !== value.type || prev.sourceId !== value.sourceId || prev.canonicalId !== value.canonicalId)) throw new Error('Entity identity collision.');
    plannedEntities.set(key, value);
  }
  for (const item of staffPlan) {
    const key = item.entityId;
    const value = { type: 'staff', sourceId: String(item.row.source_id), canonicalId: item.row.canonical_staff_id == null ? null : String(item.row.canonical_staff_id) };
    const prev = plannedEntities.get(key);
    if (prev && (prev.type !== value.type || prev.sourceId !== value.sourceId || prev.canonicalId !== value.canonicalId)) throw new Error('Entity identity collision.');
    plannedEntities.set(key, value);
  }

  if (dryRun) {
    console.log(JSON.stringify({ status: 'dry_run', backupPath, playerVersions: playerRows.length, staffVersions: staffRows.length, personEntitiesBefore: entityRows.length, plannedPlayerEntityLinks: playerPlan.length, plannedStaffEntityLinks: staffPlan.length, uniquePlannedVersionIds: plannedVersionIds.size }));
  } else {
    await sql.begin(async (tx) => {
    await tx.unsafe("SET LOCAL lock_timeout = '5s'");
    await tx.unsafe("SET LOCAL statement_timeout = '60s'");
    await tx.unsafe('LOCK TABLE pes_ingestion.person_entity IN SHARE ROW EXCLUSIVE MODE');
    await tx.unsafe('LOCK TABLE pes_ingestion.player_version IN ACCESS EXCLUSIVE MODE');
    await tx.unsafe('LOCK TABLE pes_ingestion.staff_version IN ACCESS EXCLUSIVE MODE');
    await tx.unsafe('ALTER TABLE pes_ingestion.staff_version ADD COLUMN IF NOT EXISTS source_staff_id text');

    for (const item of playerPlan) {
      const row = item.row;
      await tx.unsafe(
        "INSERT INTO pes_ingestion.person_entity (entity_id, entity_type, display_name, nationality, canonical_entity_id, source_id, raw_record, content_hash) " +
        "VALUES ($1, 'player', $2, $3, $4, $5, $6::jsonb, $7) " +
        "ON CONFLICT (entity_id) DO UPDATE SET display_name = EXCLUDED.display_name, " +
        "nationality = COALESCE(EXCLUDED.nationality, pes_ingestion.person_entity.nationality), " +
        "canonical_entity_id = COALESCE(pes_ingestion.person_entity.canonical_entity_id, EXCLUDED.canonical_entity_id), " +
        "raw_record = COALESCE(pes_ingestion.person_entity.raw_record, '{}'::jsonb) || EXCLUDED.raw_record, " +
        "content_hash = EXCLUDED.content_hash " +
        "WHERE pes_ingestion.person_entity.canonical_entity_id IS NULL OR EXCLUDED.canonical_entity_id IS NULL " +
        "OR pes_ingestion.person_entity.canonical_entity_id = EXCLUDED.canonical_entity_id",
        [item.entityId, row.source_name, row.nationality, row.canonical_player_id, row.source_id, JSON.stringify(item.raw), row.content_hash] as any,
      );
      await tx.unsafe(
        "UPDATE pes_ingestion.player_version SET version_id = $1, source_player_id = $2, raw_record = $3::jsonb WHERE version_id = $4",
        [item.versionId, item.entityId, JSON.stringify(item.raw), row.version_id] as any,
      );
    }

    for (const item of staffPlan) {
      const row = item.row;
      await tx.unsafe(
        "INSERT INTO pes_ingestion.person_entity (entity_id, entity_type, display_name, nationality, canonical_entity_id, source_id, raw_record, content_hash) " +
        "VALUES ($1, 'staff', $2, $3, $4, $5, $6::jsonb, $7) " +
        "ON CONFLICT (entity_id) DO UPDATE SET display_name = EXCLUDED.display_name, " +
        "nationality = COALESCE(EXCLUDED.nationality, pes_ingestion.person_entity.nationality), " +
        "canonical_entity_id = COALESCE(pes_ingestion.person_entity.canonical_entity_id, EXCLUDED.canonical_entity_id), " +
        "raw_record = COALESCE(pes_ingestion.person_entity.raw_record, '{}'::jsonb) || EXCLUDED.raw_record, " +
        "content_hash = EXCLUDED.content_hash " +
        "WHERE pes_ingestion.person_entity.canonical_entity_id IS NULL OR EXCLUDED.canonical_entity_id IS NULL " +
        "OR pes_ingestion.person_entity.canonical_entity_id = EXCLUDED.canonical_entity_id",
        [item.entityId, row.source_name, item.raw.nationality ?? null, row.canonical_staff_id, row.source_id, JSON.stringify(item.raw), row.content_hash] as any,
      );
      await tx.unsafe(
        "UPDATE pes_ingestion.staff_version SET version_id = $1, source_staff_id = $2, raw_record = $3::jsonb WHERE version_id = $4",
        [item.versionId, item.entityId, JSON.stringify(item.raw), row.version_id] as any,
      );
    }

    await tx.unsafe('ALTER TABLE pes_ingestion.player_version DROP CONSTRAINT IF EXISTS player_version_source_id_source_player_id_key');
    await tx.unsafe('CREATE INDEX IF NOT EXISTS player_version_source_player_idx ON pes_ingestion.player_version (source_id, source_player_id)');
    await tx.unsafe('CREATE INDEX IF NOT EXISTS staff_version_source_staff_idx ON pes_ingestion.staff_version (source_id, source_staff_id)');
    await tx.unsafe(
      'CREATE UNIQUE INDEX IF NOT EXISTS person_entity_source_canonical_unique_idx ON pes_ingestion.person_entity (source_id, entity_type, canonical_entity_id) WHERE canonical_entity_id IS NOT NULL',
    );

    const constraints = await tx.unsafe(
      "SELECT conname FROM pg_constraint WHERE conrelid = 'pes_ingestion.player_version'::regclass OR conrelid = 'pes_ingestion.staff_version'::regclass",
    ) as Array<{ conname: string }>;
    const names = new Set(constraints.map((row) => row.conname));
    if (!names.has('player_version_source_player_fk')) {
      await tx.unsafe(
        'ALTER TABLE pes_ingestion.player_version ADD CONSTRAINT player_version_source_player_fk FOREIGN KEY (source_player_id) REFERENCES pes_ingestion.person_entity(entity_id) ON UPDATE CASCADE ON DELETE RESTRICT NOT VALID',
      );
    }
    if (!names.has('staff_version_source_staff_fk')) {
      await tx.unsafe(
        'ALTER TABLE pes_ingestion.staff_version ADD CONSTRAINT staff_version_source_staff_fk FOREIGN KEY (source_staff_id) REFERENCES pes_ingestion.person_entity(entity_id) ON UPDATE CASCADE ON DELETE RESTRICT NOT VALID',
      );
    }
    await tx.unsafe('ALTER TABLE pes_ingestion.staff_version ALTER COLUMN source_staff_id SET NOT NULL');
    await tx.unsafe('ALTER TABLE pes_ingestion.player_version VALIDATE CONSTRAINT player_version_source_player_fk');
    await tx.unsafe('ALTER TABLE pes_ingestion.staff_version VALIDATE CONSTRAINT staff_version_source_staff_fk');

    const checks = await tx.unsafe(
      "SELECT " +
      "(SELECT COUNT(*)::int FROM pes_ingestion.player_version) AS players, " +
      "(SELECT COUNT(*)::int FROM pes_ingestion.staff_version) AS staff, " +
      "(SELECT COUNT(*)::int FROM pes_ingestion.player_version p JOIN pes_ingestion.person_entity e ON e.entity_id = p.source_player_id WHERE e.entity_type = 'player') AS player_links, " +
      "(SELECT COUNT(*)::int FROM pes_ingestion.staff_version s JOIN pes_ingestion.person_entity e ON e.entity_id = s.source_staff_id WHERE e.entity_type = 'staff') AS staff_links",
    ) as Array<{ players: number; staff: number; player_links: number; staff_links: number }>;
    const check = checks[0];
    if (
      Number(check.players) !== playerRows.length ||
      Number(check.staff) !== staffRows.length ||
      Number(check.player_links) !== playerRows.length ||
      Number(check.staff_links) !== staffRows.length
    ) {
      throw new Error('Post-migration referential integrity check failed.');
    }
  });

  console.log(JSON.stringify({
    status: 'committed',
    backupPath,
    playerVersions: playerRows.length,
    staffVersions: staffRows.length,
    personEntitiesBefore: entityRows.length,
    playerEntityLinks: playerPlan.length,
    staffEntityLinks: staffPlan.length,
    uniquePlayerSourceConstraintRemoved: true,
    sourceStaffIdAdded: true,
    foreignKeysValidated: true,
  }));
  }
} finally {
  await sql.end({ timeout: 5 });
}
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'unknown_migration_error');
  process.exitCode = 1;
});
