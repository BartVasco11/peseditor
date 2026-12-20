import 'server-only';

import { createHash } from 'node:crypto';
import postgres from 'postgres';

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

let client: ReturnType<typeof postgres> | undefined;

function getClient() {
  const connectionString =
    process.env.PES_INGESTION_AUDIT_DATABASE_URL ??
    process.env.PES_PRISMA_DATABASE_URL;
  if (!connectionString) return null;

  if (!client) {
    client = postgres(connectionString, {
      ssl: 'require',
      max: 1,
      connect_timeout: 10,
      idle_timeout: 20,
      prepare: false,
      connection: { application_name: 'peseditor-football-document-audit' },
    });
  }

  return client;
}

function stableId(prefix: string, value: string) {
  const hash = createHash('sha256').update(value).digest('hex');
  return `${prefix}:${hash}`;
}

export async function recordFootballDocumentIngestionAudit(
  input: AuditInput,
): Promise<AuditResult> {
  const sql = getClient();
  const { document } = input;
  const entity = document.entityRecord;
  const entityRequired =
    document.corpus === 'football_players' ||
    document.corpus === 'football_staff';

  if (!sql) {
    return {
      recorded: false,
      reason: 'prisma_postgres_not_configured',
      entityPersisted: false,
      entityReason: entity
        ? 'prisma_postgres_not_configured'
        : entityRequired
          ? 'structured_entity_record_missing'
          : 'not_applicable',
    };
  }

  const sourceId = `football-document:${document.contentHash}`;
  const jobId = `football-document-job:${document.contentHash}`;

  const entityKey = entity
    ? entity.entityType === 'player'
      ? entity.sourcePlayerId
      : `${entity.displayName}:${entity.sourceRole ?? ''}`
    : null;
  const entityId = entity
    ? stableId('person', `${sourceId}:${entity.entityType}:${entityKey}`)
    : null;
  const versionId = entity
    ? stableId(`${entity.entityType}-version`, `${sourceId}:${entityKey}`)
    : null;

  const targetTable = entity
    ? entity.entityType === 'player'
      ? 'PES.football_document_ingestion,pes_ingestion.person_entity,pes_ingestion.player_version'
      : 'PES.football_document_ingestion,pes_ingestion.person_entity,pes_ingestion.staff_version'
    : 'PES.football_document_ingestion';

  const metadata = JSON.stringify({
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
          entityId,
          versionId,
          status: 'persisted_as_noncanonical_source_version',
        }
      : {
          status: entityRequired
            ? 'structured_entity_record_missing'
            : 'not_applicable',
        },
  });

  await sql.begin(async (transaction) => {
    await transaction`
      INSERT INTO pes_ingestion.ingestion_source (
        source_id,
        source_path,
        source_type,
        content_hash,
        row_count,
        metadata
      )
      VALUES (
        ${sourceId},
        ${document.sourceUrl},
        'football_document',
        ${document.contentHash},
        1,
        ${metadata}::jsonb
      )
      ON CONFLICT (source_id) DO UPDATE SET metadata = EXCLUDED.metadata
    `;

    if (entity && entityId && versionId) {
      await transaction`
        INSERT INTO pes_ingestion.person_entity (
          entity_id,
          entity_type,
          display_name,
          nationality,
          canonical_entity_id,
          source_id,
          raw_record,
          content_hash
        )
        VALUES (
          ${entityId},
          ${entity.entityType},
          ${entity.displayName},
          ${entity.nationality ?? null},
          NULL,
          ${sourceId},
          ${JSON.stringify(entity)}::jsonb,
          ${document.contentHash}
        )
        ON CONFLICT (entity_id) DO NOTHING
      `;

      if (entity.entityType === 'player') {
        await transaction`
          INSERT INTO pes_ingestion.player_version (
            version_id,
            source_id,
            source_player_id,
            canonical_player_id,
            source_game,
            version_label,
            source_season,
            source_name,
            jersey_name,
            teams,
            nationality,
            age,
            height_cm,
            weight_kg,
            stronger_foot,
            favorite_side,
            registered_position,
            positions,
            injury,
            attributes_json,
            cards_json,
            raw_record,
            content_hash
          )
          VALUES (
            ${versionId},
            ${sourceId},
            ${entity.sourcePlayerId},
            NULL,
            ${entity.sourceGame},
            ${entity.versionLabel},
            ${entity.sourceSeason ?? null},
            ${entity.displayName},
            ${entity.jerseyName ?? null},
            ${entity.teams ?? null},
            ${entity.nationality ?? null},
            ${entity.age ?? null},
            ${entity.heightCm ?? null},
            ${entity.weightKg ?? null},
            ${entity.strongerFoot ?? null},
            ${entity.favoriteSide ?? null},
            ${entity.registeredPosition ?? null},
            ${entity.positions},
            ${entity.injury ?? null},
            ${JSON.stringify(entity.attributes)}::jsonb,
            ${JSON.stringify(entity.cards)}::jsonb,
            ${JSON.stringify(entity)}::jsonb,
            ${document.contentHash}
          )
          ON CONFLICT (source_id, source_player_id) DO NOTHING
        `;
      } else {
        await transaction`
          INSERT INTO pes_ingestion.staff_version (
            version_id,
            source_id,
            canonical_staff_id,
            source_name,
            source_role,
            source_team,
            source_season,
            version_label,
            attributes_json,
            raw_record,
            content_hash
          )
          VALUES (
            ${versionId},
            ${sourceId},
            NULL,
            ${entity.displayName},
            ${entity.sourceRole ?? null},
            ${entity.sourceTeam ?? null},
            ${entity.sourceSeason ?? null},
            ${entity.versionLabel ?? null},
            ${JSON.stringify(entity.attributes)}::jsonb,
            ${JSON.stringify(entity)}::jsonb,
            ${document.contentHash}
          )
          ON CONFLICT (version_id) DO NOTHING
        `;
      }
    }

    await transaction`
      INSERT INTO pes_ingestion.ingestion_job (
        job_id,
        source_id,
        target_table,
        status,
        source_rows,
        inserted_rows,
        updated_rows,
        rejected_rows,
        error_summary,
        metadata,
        completed_at
      )
      VALUES (
        ${jobId},
        ${sourceId},
        ${targetTable},
        'completed',
        1,
        ${(input.inserted ? 1 : 0) + (entity ? 2 : 0)},
        0,
        0,
        NULL,
        ${metadata}::jsonb,
        NOW()
      )
      ON CONFLICT (job_id) DO UPDATE SET
        target_table = EXCLUDED.target_table,
        status = EXCLUDED.status,
        metadata = EXCLUDED.metadata,
        completed_at = NOW()
    `;
  });

  return {
    recorded: true,
    reason: null,
    sourceId,
    jobId,
    entityPersisted: Boolean(entity),
    entityReason: entity
      ? null
      : entityRequired
        ? 'structured_entity_record_missing'
        : 'not_applicable',
  };
}
