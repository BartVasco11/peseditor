import { getPESMongoDb } from '@/lib/ingestion/mongodb';
import {
  normalizeFootballDocument,
  type NormalizedFootballDocument,
} from '@/lib/ingestion/football-document';
import { recordFootballDocumentIngestionAudit } from '@/lib/ingestion/prisma-postgres-audit';
import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const BATCH_SIZE = 4;
const CANONICAL_PLAYERS: Record<
  string,
  { id: string; displayName: string; nationality: string }
> = {
  'dino-zoff.html': {
    id: '32764',
    displayName: 'DINO ZOFF',
    nationality: 'Italy',
  },
  'pele.html': { id: '42898', displayName: 'PELÉ', nationality: 'Brazil' },
  'j-cruyff.html': {
    id: '71801',
    displayName: 'CRUYFF',
    nationality: 'Netherlands',
  },
  'lev-yashin.html': {
    id: '5776',
    displayName: 'LEV YASHIN',
    nationality: 'Russia',
  },
  'beckenbauer.html': {
    id: '40715',
    displayName: 'BECKENBAUER',
    nationality: 'Germany',
  },
  'di-stefano.html': {
    id: '33633',
    displayName: 'DI STÉFANO',
    nationality: 'Argentina',
  },
  'cafu.html': { id: '54720', displayName: 'CAFU', nationality: 'Brazil' },
  'maradona.html': {
    id: '33702',
    displayName: 'MARADONA',
    nationality: 'Argentina',
  },
  'b-charlton.html': {
    id: '4882',
    displayName: 'BOBBY CHARLTON',
    nationality: 'England',
  },
  'michel-platini.html': {
    id: '9129',
    displayName: 'PLATINI',
    nationality: 'France',
  },
  'roberto-carlos.html': {
    id: '43989',
    displayName: 'ROBERTO CARLOS',
    nationality: 'Brazil',
  },
  'passarella.html': {
    id: '33944',
    displayName: 'PASSARELLA',
    nationality: 'Argentina',
  },
};

type SourceDocument = {
  title: string;
  content: string;
  sourceUrl: string;
  sourceProvider: string;
  language: string;
  collectedAt: string;
  curation?: Record<string, unknown>;
  relatedSources?: string[];
};

function extractProfile(content: string): Record<string, unknown> {
  const marker = content.indexOf('## Profile as published');
  const start = marker >= 0 ? content.indexOf('{', marker) : -1;
  if (start < 0) throw new Error('profile_json_missing');

  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < content.length; index += 1) {
    const character = content[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === '{') depth += 1;
    else if (character === '}') {
      depth -= 1;
      if (depth === 0) {
        const parsed = JSON.parse(content.slice(start, index + 1)) as {
          profileAsPublished?: unknown;
        };
        if (
          !parsed.profileAsPublished ||
          typeof parsed.profileAsPublished !== 'object' ||
          Array.isArray(parsed.profileAsPublished)
        ) {
          throw new Error('profile_as_published_missing');
        }
        return parsed.profileAsPublished as Record<string, unknown>;
      }
    }
  }
  throw new Error('profile_json_unterminated');
}

function textField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function numberField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter(
        (item): item is string =>
          typeof item === 'string' && item.trim().length > 0,
      )
    : [];
}

function curateSource(source: SourceDocument) {
  const curation = source.curation ?? {};
  const pickString = (key: string) => textField(curation[key]);
  return {
    reviewStatus: 'approved_for_ingestion' as const,
    verificationStatus: 'unverified_source_content' as const,
    reliability: 'low' as const,
    ...(pickString('queueStatus')
      ? { queueStatus: pickString('queueStatus') }
      : {}),
    ...(pickString('suggestedRoute')
      ? { suggestedRoute: pickString('suggestedRoute') }
      : {}),
    ...(pickString('sourceDocument')
      ? { sourceDocument: pickString('sourceDocument') }
      : {}),
    sourceParagraphs: Array.isArray(curation.sourceParagraphs)
      ? curation.sourceParagraphs.filter(
          (value): value is number =>
            Number.isInteger(value) && Number(value) > 0,
        )
      : [],
    sourceTiers: stringArray(curation.sourceTiers),
    ...(pickString('captureMethod')
      ? { captureMethod: pickString('captureMethod') }
      : {}),
    ...(pickString('captureCompleteness')
      ? { captureCompleteness: pickString('captureCompleteness') }
      : {}),
    ...(pickString('curatorialUse')
      ? { curatorialUse: pickString('curatorialUse') }
      : {}),
    reviewFlags: stringArray(curation.reviewFlags),
  };
}

function buildVersionDocument(
  source: SourceDocument,
): NormalizedFootballDocument {
  const profile = extractProfile(source.content);
  const sourceUrl = new URL(source.sourceUrl);
  const fileName = sourceUrl.pathname.split('/').filter(Boolean).at(-1) ?? '';
  const canonical = CANONICAL_PLAYERS[fileName];
  if (!canonical)
    throw new Error(`canonical_identity_mapping_missing:${fileName}`);

  const sourceName =
    textField(profile.name) ?? textField(profile.name_as_printed);
  const sourceNationality =
    textField(profile.nation) ?? textField(profile.nation_as_printed);
  if (!sourceName || !sourceNationality) {
    throw new Error(`source_identity_incomplete:${fileName}`);
  }

  const positions = stringArray(
    profile.positions_source_codes ?? profile.source_position_codes,
  );
  const sourceVersion =
    source.content.match(/^Source version:\s*(.+)$/m)?.[1]?.trim() ??
    'not_stated';
  const publicationDate =
    source.content.match(/^Publication date:\s*(.+)$/m)?.[1]?.trim() ?? null;
  const explicitPES2013 = /PES\s*2013/i.test(
    `${source.title} ${sourceVersion}`,
  );

  return normalizeFootballDocument({
    sourceUrl: source.sourceUrl,
    sourceProvider: source.sourceProvider,
    title: source.title,
    content: source.content,
    language: source.language,
    corpus: 'football_games',
    sourceKind: 'pes_editorial_player_profile',
    collectedAt: source.collectedAt,
    relatedSources: source.relatedSources ?? [],
    curation: curateSource(source),
    entityRecord: {
      entityType: 'player',
      displayName: sourceName,
      nationality: sourceNationality,
      sourcePlayerId: `pesstats-e-frain:${fileName}`,
      canonicalPlayerId: canonical.id,
      sourceGame: explicitPES2013 ? 'PES 2013' : 'PES (edition ambiguous)',
      versionLabel: source.title.slice(0, 128),
      ...(numberField(profile.age) !== undefined
        ? { age: numberField(profile.age) }
        : {}),
      ...(numberField(profile.height_cm) !== undefined
        ? { heightCm: numberField(profile.height_cm) }
        : {}),
      ...(numberField(profile.weight_kg) !== undefined
        ? { weightKg: numberField(profile.weight_kg) }
        : {}),
      ...(textField(profile.stronger_foot)
        ? { strongerFoot: textField(profile.stronger_foot) }
        : {}),
      ...(positions[0] ? { registeredPosition: positions[0] } : {}),
      positions,
      attributes: {},
      cards: {},
      rawRecord: {
        canonicalDisplayName: canonical.displayName,
        canonicalNationality: canonical.nationality,
        sourceDisplayName: sourceName,
        sourceNationality,
        sourcePositionCodes: positions,
        sourceVersion,
        publicationDate,
        sourceUrl: source.sourceUrl,
        sourceTitle: source.title,
        profileAsPublished: profile,
        rawAttributesPreserved: true,
        attributeMappingStatus: 'pending_validated_semantic_crosswalk',
      },
    },
  });
}

export async function GET(request: Request) {
  if (process.env.VERCEL_ENV === 'production') {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }
  if (!process.env.GLAVISTED_INDEX_SECRET) {
    return NextResponse.json(
      { error: 'preview_ingestion_secret_not_configured' },
      { status: 503 },
    );
  }

  const params = new URL(request.url).searchParams;
  const batch = Number(params.get('batch'));
  const dryRun = params.get('dryRun') === '1';
  const totalBatches = 3;
  if (!Number.isInteger(batch) || batch < 1 || batch > totalBatches) {
    return NextResponse.json(
      { error: 'batch_must_be_between_1_and_3' },
      { status: 400 },
    );
  }

  try {
    const db = await getPESMongoDb();
    const sourceDocuments = (await db
      .collection('football_document_ingestion')
      .find({
        sourceKind: 'pes_editorial_player_profile',
        'curation.reviewStatus': 'approved_for_ingestion',
      })
      .sort({ sourceUrl: 1 })
      .toArray()) as unknown as SourceDocument[];

    if (sourceDocuments.length !== 12) {
      return NextResponse.json(
        {
          error: 'approved_profile_count_mismatch',
          expected: 12,
          found: sourceDocuments.length,
        },
        { status: 409 },
      );
    }

    const candidates = sourceDocuments.map((source) => {
      const document = buildVersionDocument(source);
      return {
        document,
        sourceName: document.entityRecord?.displayName ?? source.title,
        canonicalPlayerId:
          document.entityRecord?.entityType === 'player'
            ? (document.entityRecord.canonicalPlayerId ?? null)
            : null,
        sourceGame:
          document.entityRecord?.entityType === 'player'
            ? document.entityRecord.sourceGame
            : null,
      };
    });
    const selected = candidates.slice(
      (batch - 1) * BATCH_SIZE,
      batch * BATCH_SIZE,
    );

    if (dryRun) {
      return NextResponse.json({
        status: 'dry_run',
        batch,
        totalBatches,
        totalProfiles: candidates.length,
        selected: selected.map((item) => ({
          sourceName: item.sourceName,
          canonicalPlayerId: item.canonicalPlayerId,
          sourceGame: item.sourceGame,
          documentId: item.document.documentId,
        })),
      });
    }

    const results = [];
    for (const item of selected) {
      const result = await recordFootballDocumentIngestionAudit({
        document: item.document,
        documentId: item.document.documentId,
        inserted: false,
        duplicate: true,
        vectorIndex: {
          indexed: false,
          reason: 'version_metadata_only_existing_source_document',
          chunks: 0,
        },
      });
      results.push({
        sourceName: item.sourceName,
        canonicalPlayerId: item.canonicalPlayerId,
        sourceGame: item.sourceGame,
        entityPersisted: result.entityPersisted,
        entityReason: result.entityReason,
        auditRecorded: result.recorded,
        auditReason: result.reason,
        sourceId: result.sourceId,
        jobId: result.jobId,
      });
    }

    const persisted = results.filter((item) => item.entityPersisted).length;
    return NextResponse.json(
      {
        status: persisted === results.length ? 'persisted' : 'partial',
        batch,
        totalBatches,
        processed: results.length,
        persisted,
        failed: results.length - persisted,
        results,
      },
      { status: persisted === results.length ? 200 : 207 },
    );
  } catch (error) {
    return NextResponse.json(
      {
        error: 'player_version_batch_failed',
        message:
          error instanceof Error ? error.message.slice(0, 500) : 'unknown',
      },
      { status: 503 },
    );
  }
}
