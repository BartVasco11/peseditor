import 'server-only';

import { createHash } from 'node:crypto';
import postgres from 'postgres';

import {
  capAttributesToCanonicalPartial,
  type AttributeCapEvent,
} from './canonical-attribute-cap';
import {
  normalizeCanonicalName,
  normalizeCanonicalNationality,
  resolveCanonicalBenchmark,
} from './canonical-benchmark-cache';
import type { NormalizedFootballDocument } from './football-document';

type VectorIndexStatus = {
  indexed: boolean;
  reason: string | null;
  chunks: number;
};

type AuditInput = {
  document: NormalizedFootballDocument;
  documentId: string;
  inserted: boolean;
  duplicate: boolean;
  vectorIndex: VectorIndexStatus;
};

type AuditResult = {
  recorded: boolean;
  reason: string | null;
  sourceId?: string;
  jobId?: string;
  entityPersisted: boolean;
  entityReason: string | null;
};

type PreparedEntity = {
  entityId: string;
  versionId: string;
  canonicalId: string | null;
  canonicalMatchStatus: string;
  canonicalMatchMethod: string | null;
  persistedAttributes: Record<string, unknown>;
  capEvents: AttributeCapEvent[];
  unresolvedAttributeCount: number;
  rawRecord: Record<string, unknown>;
};

type SqlExecutor = {
  unsafe: (query: string, parameters: unknown[]) => Promise<unknown[]>;
};

const clients = new Map<string, ReturnType<typeof postgres>>();

const INSERT_SOURCE_SQL = [
  'INSERT INTO pes_ingestion.ingestion_source (',
  '  source_id, source_path, source_type, content_hash, row_count, metadata',
  ') VALUES ($1, $2, $3, $4, $5, $6::jsonb)',
  'ON CONFLICT (source_id) DO UPDATE SET',
  '  source_path = EXCLUDED.source_path,',
  '  source_type = EXCLUDED.source_type,',
  '  content_hash = EXCLUDED.content_hash,',
  '  row_count = EXCLUDED.row_count,',
  '  metadata = EXCLUDED.metadata',
].join('\n');

const UPSERT_PERSON_ENTITY_SQL = [
  'INSERT INTO pes_ingestion.person_entity (',
  '  entity_id, entity_type, display_name, nationality, canonical_entity_id,',
  '  source_id, raw_record, content_hash',
  ') VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)',
  'ON CONFLICT (entity_id) DO UPDATE SET',
  '  display_name = EXCLUDED.display_name,',
  '  nationality = COALESCE(EXCLUDED.nationality, pes_ingestion.person_entity.nationality),',
  '  canonical_entity_id = COALESCE(',
  '    pes_ingestion.person_entity.canonical_entity_id,',
  '    EXCLUDED.canonical_entity_id',
  '  ),',
  "  raw_record = COALESCE(pes_ingestion.person_entity.raw_record, '{}'::jsonb) || EXCLUDED.raw_record,",
  '  content_hash = EXCLUDED.content_hash',
  'WHERE pes_ingestion.person_entity.canonical_entity_id IS NULL',
  '   OR EXCLUDED.canonical_entity_id IS NULL',
  '   OR pes_ingestion.person_entity.canonical_entity_id = EXCLUDED.canonical_entity_id',
  'RETURNING entity_id',
].join('\n');

const UPSERT_PLAYER_VERSION_SQL = [
  'INSERT INTO pes_ingestion.player_version (',
  '  version_id, source_id, source_player_id, canonical_player_id,',
  '  canonical_match_status, source_game, version_label, source_season,',
  '  source_name, jersey_name, teams, nationality, age, height_cm, weight_kg,',
  '  stronger_foot, favorite_side, registered_position, positions, injury,',
  '  attributes_json, cards_json, raw_record, content_hash',
  ') VALUES (',
  '  $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,',
  '  $16, $17, $18, $19, $20, $21::jsonb, $22::jsonb, $23::jsonb, $24',
  ')',
  'ON CONFLICT (version_id) DO UPDATE SET',
  '  source_player_id = EXCLUDED.source_player_id,',
  '  source_game = COALESCE(EXCLUDED.source_game, pes_ingestion.player_version.source_game),',
  '  version_label = COALESCE(EXCLUDED.version_label, pes_ingestion.player_version.version_label),',
  '  source_season = COALESCE(EXCLUDED.source_season, pes_ingestion.player_version.source_season),',
  '  source_name = EXCLUDED.source_name,',
  '  jersey_name = COALESCE(EXCLUDED.jersey_name, pes_ingestion.player_version.jersey_name),',
  '  teams = COALESCE(EXCLUDED.teams, pes_ingestion.player_version.teams),',
  '  nationality = COALESCE(EXCLUDED.nationality, pes_ingestion.player_version.nationality),',
  '  age = COALESCE(EXCLUDED.age, pes_ingestion.player_version.age),',
  '  height_cm = COALESCE(EXCLUDED.height_cm, pes_ingestion.player_version.height_cm),',
  '  weight_kg = COALESCE(EXCLUDED.weight_kg, pes_ingestion.player_version.weight_kg),',
  '  stronger_foot = COALESCE(EXCLUDED.stronger_foot, pes_ingestion.player_version.stronger_foot),',
  '  favorite_side = COALESCE(EXCLUDED.favorite_side, pes_ingestion.player_version.favorite_side),',
  '  registered_position = COALESCE(EXCLUDED.registered_position, pes_ingestion.player_version.registered_position),',
  '  positions = COALESCE(EXCLUDED.positions, pes_ingestion.player_version.positions),',
  '  injury = COALESCE(EXCLUDED.injury, pes_ingestion.player_version.injury),',
  '  canonical_player_id = COALESCE(pes_ingestion.player_version.canonical_player_id, EXCLUDED.canonical_player_id),',
  '  canonical_match_status = CASE',
  '    WHEN EXCLUDED.canonical_player_id IS NOT NULL THEN EXCLUDED.canonical_match_status',
  '    WHEN pes_ingestion.player_version.canonical_player_id IS NOT NULL THEN pes_ingestion.player_version.canonical_match_status',
  '    ELSE EXCLUDED.canonical_match_status',
  '  END,',
  '  attributes_json = CASE',
  '    WHEN EXCLUDED.canonical_player_id IS NOT NULL THEN EXCLUDED.attributes_json',
  '    WHEN pes_ingestion.player_version.canonical_player_id IS NOT NULL THEN pes_ingestion.player_version.attributes_json',
  '    ELSE COALESCE(pes_ingestion.player_version.attributes_json, EXCLUDED.attributes_json)',
  '  END,',
  '  cards_json = COALESCE(EXCLUDED.cards_json, pes_ingestion.player_version.cards_json),',
  "  raw_record = COALESCE(pes_ingestion.player_version.raw_record, '{}'::jsonb) || EXCLUDED.raw_record,",
  '  content_hash = EXCLUDED.content_hash',
  'WHERE pes_ingestion.player_version.canonical_player_id IS NULL',
  '   OR EXCLUDED.canonical_player_id IS NULL',
  '   OR pes_ingestion.player_version.canonical_player_id = EXCLUDED.canonical_player_id',
  'RETURNING version_id',
].join('\n');

const UPSERT_STAFF_VERSION_SQL = [
  'INSERT INTO pes_ingestion.staff_version (',
  '  version_id, source_id, source_staff_id, canonical_staff_id, source_name,',
  '  source_role, source_team, source_season, version_label, attributes_json,',
  '  raw_record, content_hash',
  ') VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12)',
  'ON CONFLICT (version_id) DO UPDATE SET',
  '  source_staff_id = EXCLUDED.source_staff_id,',
  '  source_name = EXCLUDED.source_name,',
  '  source_role = COALESCE(EXCLUDED.source_role, pes_ingestion.staff_version.source_role),',
  '  source_team = COALESCE(EXCLUDED.source_team, pes_ingestion.staff_version.source_team),',
  '  source_season = COALESCE(EXCLUDED.source_season, pes_ingestion.staff_version.source_season),',
  '  version_label = COALESCE(EXCLUDED.version_label, pes_ingestion.staff_version.version_label),',
  '  canonical_staff_id = COALESCE(pes_ingestion.staff_version.canonical_staff_id, EXCLUDED.canonical_staff_id),',
  '  attributes_json = CASE',
  '    WHEN EXCLUDED.canonical_staff_id IS NOT NULL THEN EXCLUDED.attributes_json',
  '    WHEN pes_ingestion.staff_version.canonical_staff_id IS NOT NULL THEN pes_ingestion.staff_version.attributes_json',
  '    ELSE COALESCE(pes_ingestion.staff_version.attributes_json, EXCLUDED.attributes_json)',
  '  END,',
  "  raw_record = COALESCE(pes_ingestion.staff_version.raw_record, '{}'::jsonb) || EXCLUDED.raw_record,",
  '  content_hash = EXCLUDED.content_hash',
  'WHERE pes_ingestion.staff_version.canonical_staff_id IS NULL',
  '   OR EXCLUDED.canonical_staff_id IS NULL',
  '   OR pes_ingestion.staff_version.canonical_staff_id = EXCLUDED.canonical_staff_id',
  'RETURNING version_id',
].join('\n');

const UPSERT_INGESTION_JOB_SQL = [
  'INSERT INTO pes_ingestion.ingestion_job (',
  '  job_id, source_id, target_table, status, source_rows, inserted_rows,',
  '  updated_rows, rejected_rows, error_summary, metadata, completed_at',
  ') VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, NOW())',
  'ON CONFLICT (job_id) DO UPDATE SET',
  '  target_table = EXCLUDED.target_table,',
  '  status = EXCLUDED.status,',
  '  inserted_rows = EXCLUDED.inserted_rows,',
  '  metadata = EXCLUDED.metadata,',
  '  completed_at = NOW()',
].join('\n');

function getClient(
  connectionString: string | undefined,
  applicationName: string,
) {
  if (!connectionString) return null;

  const existing = clients.get(connectionString);
  if (existing) return existing;

  const client = postgres(connectionString, {
    ssl: 'require',
    max: 1,
    connect_timeout: 10,
    idle_timeout: 20,
    prepare: false,
    connection: { application_name: applicationName },
  });

  clients.set(connectionString, client);
  return client;
}

/**
 * In Preview, source/job audit metadata can remain isolated in Neon.
 * Alternative player/staff versions always go to Prisma Postgres.
 */
function getAuditClient() {
  return getClient(
    process.env.PES_INGESTION_AUDIT_DATABASE_URL ??
      process.env.PES_PRISMA_DATABASE_URL,
    'peseditor-football-ingestion-audit',
  );
}

function getVersionClient() {
  return getClient(
    process.env.PES_PRISMA_DATABASE_URL,
    'peseditor-prisma-alternative-versions',
  );
}

function stableId(prefix: string, value: string) {
  const hash = createHash('sha256').update(value).digest('hex');
  return `${prefix}:${hash}`;
}

function stableEntityId(entityType: 'player' | 'staff', value: string) {
  const prefix = entityType === 'player' ? 'pe' : 'se';
  const hash = createHash('sha256').update(value).digest('hex');
  return `${prefix}_${hash.slice(0, 16)}`;
}

function stableVersionId(entityType: 'player' | 'staff', value: string) {
  const prefix = entityType === 'player' ? 'pv' : 'sv';
  const hash = createHash('sha256').update(value).digest('hex');
  return `${prefix}_${hash.slice(0, 16)}`;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(
    ([left], [right]) => left.localeCompare(right),
  );
  return `{${entries
    .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
    .join(',')}}`;
}

function mapCanonicalResolutionStatus(status: string) {
  switch (status) {
    case 'ambiguous':
      return 'canonical_match_ambiguous';
    case 'nationality_mismatch':
      return 'canonical_nationality_mismatch';
    case 'explicit_id_not_found':
      return 'canonical_id_not_found';
    case 'identity_mismatch':
      return 'canonical_identity_mismatch';
    default:
      return 'canonical_benchmark_unavailable';
  }
}

async function prepareEntity(
  document: NormalizedFootballDocument,
  sourceId: string,
): Promise<
  | { prepared: PreparedEntity; reason: null }
  | { prepared: null; reason: string }
> {
  const entity = document.entityRecord;
  if (!entity) {
    return { prepared: null, reason: 'structured_entity_record_missing' };
  }

  let resolution: Awaited<ReturnType<typeof resolveCanonicalBenchmark>> | null =
    null;
  try {
    resolution = await resolveCanonicalBenchmark({
      entityType: entity.entityType,
      displayName:
        typeof entity.rawRecord.canonicalDisplayName === 'string'
          ? entity.rawRecord.canonicalDisplayName
          : entity.displayName,
      nationality:
        typeof entity.rawRecord.canonicalNationality === 'string'
          ? entity.rawRecord.canonicalNationality
          : entity.nationality,
      explicitId:
        entity.entityType === 'player'
          ? entity.canonicalPlayerId
          : entity.canonicalStaffId,
    });
  } catch {
    // Preserve the source version even when the canonical benchmark service is
    // temporarily unavailable. Numeric attributes remain quarantined below.
    resolution = null;
  }

  const matchedResolution =
    resolution?.status === 'matched' ? resolution : null;
  const matched = matchedResolution !== null;
  const canonicalId = matchedResolution?.profile.id ?? null;
  const canonicalMatchStatus = matchedResolution
    ? matchedResolution.method === 'explicit_id'
      ? 'matched_exact_id'
      : 'matched_exact_name'
    : resolution?.status === 'not_found'
      ? 'not_in_canonical_base'
      : resolution
        ? mapCanonicalResolutionStatus(resolution.status)
        : 'canonical_benchmark_unavailable';
  const canonicalMatchMethod = matchedResolution?.method ?? null;

  const sourceIdentity =
    entity.entityType === 'player'
      ? entity.sourcePlayerId
      : entity.sourceStaffId;
  const isGeneratedVersionId =
    typeof sourceIdentity === 'string' &&
    /^(pv_|sv_|player-version:|staff-version:)/i.test(sourceIdentity);
  const existingEntityId =
    typeof sourceIdentity === 'string' &&
    (entity.entityType === 'player'
      ? /^pe_/i.test(sourceIdentity)
      : /^se_/i.test(sourceIdentity))
      ? sourceIdentity
      : null;
  const sourceRawRecord =
    entity.rawRecord && typeof entity.rawRecord === 'object'
      ? (entity.rawRecord as Record<string, unknown>)
      : {};
  const birthDate =
    sourceRawRecord.birthDate ??
    sourceRawRecord.birth_date ??
    sourceRawRecord.dateOfBirth ??
    sourceRawRecord.date_of_birth;
  const fallbackIdentity = [
    `name:${normalizeCanonicalName(entity.displayName)}`,
    `nationality:${normalizeCanonicalNationality(entity.nationality ?? '')}`,
    `birth:${normalizeCanonicalName(String(birthDate ?? ''))}`,
    ...(entity.entityType === 'staff'
      ? [
          `role:${normalizeCanonicalName(entity.sourceRole ?? '')}`,
          `team:${normalizeCanonicalName(entity.sourceTeam ?? '')}`,
        ]
      : []),
  ].join('|');
  const identityKey = existingEntityId
    ? `existing:${existingEntityId}`
    : canonicalId
      ? `canonical:${canonicalId}`
      : sourceIdentity && !isGeneratedVersionId
        ? `source:${sourceIdentity}`
        : fallbackIdentity;
  const entityId =
    existingEntityId ??
    stableEntityId(
      entity.entityType,
      `${sourceId}:${entity.entityType}:${identityKey}`,
    );
  const versionFingerprint = stableStringify({
    sourceGame: 'sourceGame' in entity ? entity.sourceGame : null,
    versionLabel: entity.versionLabel ?? null,
    sourceSeason: entity.sourceSeason ?? null,
    attributes: entity.attributes,
    age: entity.age ?? null,
    ageRange: entity.ageRange ?? null,
    heightCm: entity.heightCm ?? null,
    weightKg: entity.weightKg ?? null,
    rawRecord: sourceRawRecord,
  });
  const versionId = stableVersionId(
    entity.entityType,
    `${sourceId}:${entityId}:${versionFingerprint}`,
  );

  let persistedAttributes: Record<string, unknown> = {};
  let capEvents: AttributeCapEvent[] = [];
  let unresolvedAttributes: Record<string, unknown> = {};
  let unresolvedAttributeReasons: Record<string, string> = {};

  if (matchedResolution) {
    const capped = capAttributesToCanonicalPartial(
      entity.attributes,
      matchedResolution.profile.attributes,
    );
    persistedAttributes = capped.attributes;
    capEvents = capped.events;
    unresolvedAttributes = capped.unresolvedAttributes;
    unresolvedAttributeReasons = capped.unresolvedReasons;
  } else if (resolution?.status === 'not_found') {
    // A genuinely noncanonical entity has no canonical peak to cap against.
    persistedAttributes = { ...entity.attributes };
  } else {
    // Ambiguous identity, conflicting nationality/ID, or unavailable benchmark:
    // persist the version metadata now, but hold numeric ratings until resolved.
    for (const [key, value] of Object.entries(entity.attributes)) {
      const numeric =
        typeof value === 'number'
          ? Number.isFinite(value)
          : typeof value === 'string' && value.trim() !== ''
            ? Number.isFinite(Number(value))
            : false;
      if (numeric) {
        unresolvedAttributes[key] = value;
        unresolvedAttributeReasons[key] = canonicalMatchStatus;
      } else {
        persistedAttributes[key] = value;
      }
    }
  }

  const rawRecord: Record<string, unknown> = {
    ...entity,
    ...(entity.entityType === 'player'
      ? { sourcePlayerId: entityId }
      : { sourceStaffId: entityId }),
    'Id.': canonicalId,
    canonicalMatch: {
      status: canonicalMatchStatus,
      method: canonicalMatchMethod,
      canonicalId,
      canonicalName: matchedResolution?.profile.displayName ?? null,
      canonicalNationality: matchedResolution?.profile.nationality ?? null,
      canonicalSourceSha256: matchedResolution?.profile.sourceSha256 ?? null,
    },
    physicalProfile: {
      age: entity.age ?? null,
      ageRange: entity.ageRange ?? null,
      heightCm: entity.heightCm ?? null,
      weightKg: entity.weightKg ?? null,
      referenceDate: document.historicalReferenceDate,
      referencePeriodStart: document.referencePeriodStart,
      referencePeriodEnd: document.referencePeriodEnd,
      missingFields: [
        ...(entity.age === undefined && !entity.ageRange
          ? ['age_or_age_range']
          : []),
        ...(entity.heightCm === undefined ? ['height_cm'] : []),
        ...(entity.weightKg === undefined ? ['weight_kg'] : []),
      ],
    },
    attributeCap: {
      applied: capEvents.length > 0,
      eventCount: capEvents.length,
      events: capEvents,
      originalAttributes: entity.attributes,
      persistedAttributes,
      unresolvedAttributes,
      unresolvedAttributeReasons,
      pendingResolution: Object.keys(unresolvedAttributes).length > 0,
    },
  };

  return {
    prepared: {
      entityId,
      versionId,
      canonicalId,
      canonicalMatchStatus,
      canonicalMatchMethod,
      persistedAttributes,
      capEvents,
      unresolvedAttributeCount: Object.keys(unresolvedAttributes).length,
      rawRecord,
    },
    reason: null,
  };
}

function buildMetadata(
  input: AuditInput,
  entityState: {
    entityPersisted: boolean;
    entityReason: string | null;
    prepared: PreparedEntity | null;
  },
) {
  const document = input.document;
  const entity = document.entityRecord;

  return {
    documentId: input.documentId,
    corpus: document.corpus,
    title: document.title,
    sourceProvider: document.sourceProvider,
    sourceKind: document.sourceKind,
    language: document.language,
    collectedAt: document.collectedAt,
    historicalReferenceDate: document.historicalReferenceDate,
    referencePeriodStart: document.referencePeriodStart,
    referencePeriodEnd: document.referencePeriodEnd,
    relatedSources: document.relatedSources,
    curation: document.curation ?? null,
    mongo: {
      collection: 'PES.football_document_ingestion',
      inserted: input.inserted,
      duplicate: input.duplicate,
    },
    vectorIndex: input.vectorIndex,
    entity: entity
      ? {
          entityType: entity.entityType,
          entityId: entityState.prepared?.entityId ?? null,
          versionId: entityState.prepared?.versionId ?? null,
          canonicalId: entityState.prepared?.canonicalId ?? null,
          canonicalMatchStatus:
            entityState.prepared?.canonicalMatchStatus ?? 'blocked',
          canonicalMatchMethod:
            entityState.prepared?.canonicalMatchMethod ?? null,
          attributeCapApplied:
            (entityState.prepared?.capEvents.length ?? 0) > 0,
          attributeCapEvents: entityState.prepared?.capEvents ?? [],
          unresolvedAttributeCount:
            entityState.prepared?.unresolvedAttributeCount ?? 0,
          status: entityState.entityPersisted
            ? entityState.prepared?.canonicalId
              ? entityState.prepared.unresolvedAttributeCount > 0
                ? 'persisted_as_canonical_alternative_version_with_pending_attributes'
                : 'persisted_as_canonical_alternative_version'
              : entityState.prepared?.canonicalMatchStatus ===
                  'not_in_canonical_base'
                ? 'persisted_as_noncanonical_version'
                : 'persisted_with_identity_or_benchmark_review_pending'
            : 'blocked',
          reason: entityState.entityReason,
        }
      : { status: 'not_applicable' },
  };
}

async function insertSourceRecord(
  transaction: SqlExecutor,
  sourceId: string,
  document: NormalizedFootballDocument,
  metadata: string,
) {
  await transaction.unsafe(INSERT_SOURCE_SQL, [
    sourceId,
    document.sourceUrl,
    'football_document',
    document.contentHash,
    1,
    metadata,
  ]);
}

async function persistEntityVersion(
  sql: ReturnType<typeof postgres>,
  sourceId: string,
  document: NormalizedFootballDocument,
  prepared: PreparedEntity,
) {
  const entity = document.entityRecord;
  if (!entity) return;

  const rawRecord = JSON.stringify(prepared.rawRecord);
  const sourceMetadata = JSON.stringify({
    documentId: document.documentId,
    corpus: document.corpus,
    title: document.title,
    sourceProvider: document.sourceProvider,
    sourceKind: document.sourceKind,
    curation: document.curation ?? null,
    canonicalMatchStatus: prepared.canonicalMatchStatus,
    canonicalMatchMethod: prepared.canonicalMatchMethod,
    canonicalId: prepared.canonicalId,
    attributeCapApplied: prepared.capEvents.length > 0,
    attributeCapEvents: prepared.capEvents,
    unresolvedAttributeCount: prepared.unresolvedAttributeCount,
  });

  await sql.begin(async (transaction) => {
    await insertSourceRecord(
      transaction as unknown as SqlExecutor,
      sourceId,
      document,
      sourceMetadata,
    );

    const entityRows = await transaction.unsafe(UPSERT_PERSON_ENTITY_SQL, [
      prepared.entityId,
      entity.entityType,
      entity.displayName,
      entity.nationality ?? null,
      prepared.canonicalId,
      sourceId,
      rawRecord,
      document.contentHash,
    ]);

    if (entityRows.length === 0) {
      throw new Error('canonical_entity_link_conflict');
    }

    if (entity.entityType === 'player') {
      const versionRows = await transaction.unsafe(UPSERT_PLAYER_VERSION_SQL, [
        prepared.versionId,
        sourceId,
        prepared.entityId,
        prepared.canonicalId,
        prepared.canonicalMatchStatus,
        entity.sourceGame,
        entity.versionLabel,
        entity.sourceSeason ?? null,
        entity.displayName,
        entity.jerseyName ?? null,
        entity.teams ?? null,
        entity.nationality ?? null,
        entity.age ?? null,
        entity.heightCm ?? null,
        entity.weightKg ?? null,
        entity.strongerFoot ?? null,
        entity.favoriteSide ?? null,
        entity.registeredPosition ?? null,
        entity.positions,
        entity.injury ?? null,
        JSON.stringify(prepared.persistedAttributes),
        JSON.stringify(entity.cards),
        rawRecord,
        document.contentHash,
      ]);

      if (versionRows.length === 0) {
        throw new Error('canonical_player_link_conflict');
      }
    } else {
      const versionRows = await transaction.unsafe(UPSERT_STAFF_VERSION_SQL, [
        prepared.versionId,
        sourceId,
        prepared.entityId,
        prepared.canonicalId,
        entity.displayName,
        entity.sourceRole ?? null,
        entity.sourceTeam ?? null,
        entity.sourceSeason ?? null,
        entity.versionLabel ?? null,
        JSON.stringify(prepared.persistedAttributes),
        rawRecord,
        document.contentHash,
      ]);

      if (versionRows.length === 0) {
        throw new Error('canonical_staff_link_conflict');
      }
    }
  });
}

async function persistAuditRecord(
  sql: ReturnType<typeof postgres>,
  input: AuditInput,
  sourceId: string,
  jobId: string,
  targetTable: string,
  metadata: string,
  entityPersisted: boolean,
) {
  await sql.begin(async (transaction) => {
    await insertSourceRecord(
      transaction as unknown as SqlExecutor,
      sourceId,
      input.document,
      metadata,
    );

    await transaction.unsafe(UPSERT_INGESTION_JOB_SQL, [
      jobId,
      sourceId,
      targetTable,
      'completed',
      1,
      (input.inserted ? 1 : 0) + (entityPersisted ? 2 : 0),
      0,
      0,
      null,
      metadata,
    ]);
  });
}

export async function recordFootballDocumentIngestionAudit(
  input: AuditInput,
): Promise<AuditResult> {
  const auditSql = getAuditClient();
  const versionSql = getVersionClient();
  const document = input.document;
  const entity = document.entityRecord;
  const sourceId = stableId(
    'football-source',
    `${document.sourceUrl}|${document.sourceProvider}|${document.sourceKind}`,
  );
  const jobId = stableId(
    'football-document-job',
    `${sourceId}|${document.contentHash}`,
  );
  const targetTable = entity
    ? entity.entityType === 'player'
      ? 'PES.football_document_ingestion,pes_ingestion.person_entity,pes_ingestion.player_version'
      : 'PES.football_document_ingestion,pes_ingestion.person_entity,pes_ingestion.staff_version'
    : 'PES.football_document_ingestion';

  let prepared: PreparedEntity | null = null;
  let entityReason: string | null = entity ? null : 'not_applicable';
  let entityPersisted = false;

  if (entity) {
    const result = await prepareEntity(document, sourceId);
    prepared = result.prepared;
    entityReason = result.reason;

    if (prepared && !versionSql) {
      prepared = null;
      entityReason = 'prisma_postgres_not_configured';
    }

    if (prepared && versionSql) {
      try {
        await persistEntityVersion(versionSql, sourceId, document, prepared);
        entityPersisted = true;
        entityReason = null;
      } catch (error) {
        prepared = null;
        entityReason =
          error instanceof Error && error.message.startsWith('canonical_')
            ? error.message
            : 'prisma_version_write_failed';
      }
    }
  }

  const metadata = JSON.stringify(
    buildMetadata(input, {
      entityPersisted,
      entityReason,
      prepared,
    }),
  );

  if (!auditSql) {
    return {
      recorded: false,
      reason: 'audit_database_not_configured',
      sourceId,
      jobId,
      entityPersisted,
      entityReason,
    };
  }

  try {
    await persistAuditRecord(
      auditSql,
      input,
      sourceId,
      jobId,
      targetTable,
      metadata,
      entityPersisted,
    );
  } catch {
    return {
      recorded: false,
      reason: 'audit_write_failed',
      sourceId,
      jobId,
      entityPersisted,
      entityReason,
    };
  }

  return {
    recorded: true,
    reason: null,
    sourceId,
    jobId,
    entityPersisted,
    entityReason,
  };
}
