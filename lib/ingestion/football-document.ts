import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { z } from 'zod';

const sourceProviders = [
  'tubealfred',
  'youtube_transcript_api',
  'firecrawl',
  'jina',
  'tavily',
  'scrapingbee',
  'exa',
  'parallel',
  'manual',
] as const;
const corpora = [
  'football_general',
  'football_language',
  'football_knowledge',
  'football_games',
  'football_players',
  'football_staff',
  'football_clubs',
  'football_national_teams',
  'football_organizations',
  'football_competitions',
] as const;

const curationSchema = z
  .object({
    reviewStatus: z.enum([
      'pending_review',
      'approved_for_ingestion',
      'rejected',
      'excluded',
    ]),
    verificationStatus: z
      .enum([
        'unverified_source_content',
        'verified_source_transcription',
        'verified_primary_source',
      ])
      .optional(),
    reliability: z.enum(['low', 'medium', 'high']).optional(),
    queueStatus: z.string().trim().max(120).optional(),
    suggestedRoute: z.string().trim().max(160).optional(),
    sourceDocument: z.string().trim().max(200).optional(),
    sourceParagraphs: z
      .array(z.number().int().positive())
      .max(1000)
      .default([]),
    sourceTiers: z.array(z.string().trim().max(80)).max(20).default([]),
    captureMethod: z.string().trim().max(120).optional(),
    captureCompleteness: z.string().trim().max(80).optional(),
    curatorialUse: z.string().trim().max(2000).optional(),
    reviewFlags: z.array(z.string().trim().max(500)).max(50).default([]),
  })
  .strict();

const entityRecordBaseSchema = z.object({
  displayName: z.string().trim().min(1).max(200),
  nationality: z.string().trim().max(80).optional(),
  rawRecord: z.record(z.string(), z.unknown()).default({}),
});

const playerEntityRecordSchema = entityRecordBaseSchema.extend({
  entityType: z.literal('player'),
  sourcePlayerId: z.string().trim().min(1).max(128),
  canonicalPlayerId: z.string().trim().min(1).max(128).optional(),
  sourceGame: z.string().trim().min(1).max(128),
  versionLabel: z.string().trim().min(1).max(128),
  sourceSeason: z.string().trim().max(64).optional(),
  jerseyName: z.string().trim().max(80).optional(),
  teams: z.string().trim().max(200).optional(),
  age: z.number().int().min(0).max(60).optional(),
  ageRange: z.string().trim().max(40).optional(),
  heightCm: z.number().int().min(100).max(250).optional(),
  weightKg: z.number().min(30).max(200).optional(),
  strongerFoot: z.string().trim().max(20).optional(),
  favoriteSide: z.string().trim().max(20).optional(),
  registeredPosition: z.string().trim().max(40).optional(),
  positions: z.array(z.string().trim().min(1).max(40)).max(10).default([]),
  injury: z.number().int().min(0).max(8).optional(),
  attributes: z.record(z.string(), z.number().min(0).max(99)).default({}),
  cards: z
    .record(z.string(), z.union([z.boolean(), z.string().max(80)]))
    .default({}),
});

const staffEntityRecordSchema = entityRecordBaseSchema.extend({
  entityType: z.literal('staff'),
  sourceStaffId: z.string().trim().min(1).max(128).optional(),
  canonicalStaffId: z.string().trim().min(1).max(128).optional(),
  sourceRole: z.string().trim().max(100).optional(),
  sourceTeam: z.string().trim().max(120).optional(),
  sourceSeason: z.string().trim().max(64).optional(),
  versionLabel: z.string().trim().max(128).optional(),
  age: z.number().int().min(0).max(100).optional(),
  ageRange: z.string().trim().max(40).optional(),
  heightCm: z.number().int().min(100).max(250).optional(),
  weightKg: z.number().min(30).max(200).optional(),
  attributes: z
    .record(z.string(), z.union([z.number(), z.string(), z.boolean()]))
    .default({}),
});

const entityRecordSchema = z.discriminatedUnion('entityType', [
  playerEntityRecordSchema,
  staffEntityRecordSchema,
]);

const FootballDocumentInputSchema = z
  .object({
    sourceUrl: z.string().url().max(2048),
    sourceProvider: z.enum(sourceProviders),
    title: z.string().trim().min(1).max(500),
    content: z.string().trim().min(1).max(250_000),
    language: z.string().trim().min(2).max(16),
    corpus: z.enum(corpora),
    sourceKind: z.string().trim().min(1).max(80),
    collectedAt: z.string().datetime({ offset: true }),
    historicalReferenceDate: z.string().date().optional(),
    referencePeriodStart: z.string().date().optional(),
    referencePeriodEnd: z.string().date().optional(),
    relatedSources: z.array(z.string().url().max(2048)).max(20).default([]),
    entityRecord: entityRecordSchema.optional(),
    curation: curationSchema.optional(),
  })
  .superRefine((value, context) => {
    const isVersionedGamePlayerProfile =
      value.corpus === 'football_games' &&
      value.sourceKind === 'pes_editorial_player_profile';

    if (
      value.entityRecord?.entityType === 'player' &&
      value.corpus !== 'football_players' &&
      !isVersionedGamePlayerProfile
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['entityRecord'],
        message: 'Player entity records must use the football_players corpus, except versioned PES editorial player profiles in the football_games corpus.',
      });
    }

    if (
      value.entityRecord?.entityType === 'staff' &&
      value.corpus !== 'football_staff'
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['entityRecord'],
        message: 'Staff entity records must use the football_staff corpus.',
      });
    }

    if (value.sourceProvider !== 'manual' && !value.curation) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['curation'],
        message:
          'Automated captures require an approved curation envelope before ingestion.',
      });
    }

    if (
      value.curation &&
      value.curation.reviewStatus !== 'approved_for_ingestion'
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['curation', 'reviewStatus'],
        message:
          'Staged content must be approved for ingestion before it can be persisted.',
      });
    }

    if (
      value.curation?.queueStatus?.toLowerCase().includes('pending') ||
      /do_not_crawl|exclude/i.test(value.curation?.suggestedRoute ?? '')
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['curation'],
        message:
          'Pending or excluded staging items cannot enter the ingestion pipeline.',
      });
    }
  });

export type FootballDocumentInput = z.input<typeof FootballDocumentInputSchema>;

export type NormalizedFootballDocument = {
  schemaVersion: 1;
  documentId: string;
  contentHash: string;
  sourceUrl: string;
  sourceProvider: (typeof sourceProviders)[number];
  title: string;
  content: string;
  language: string;
  corpus: (typeof corpora)[number];
  sourceKind: string;
  collectedAt: string;
  historicalReferenceDate: string | null;
  referencePeriodStart: string | null;
  referencePeriodEnd: string | null;
  relatedSources: string[];
  entityRecord?: z.infer<typeof entityRecordSchema>;
  curation?: z.infer<typeof curationSchema>;
  reliability: 'low' | 'medium' | 'high';
  verificationStatus:
    | 'unverified_source_content'
    | 'verified_source_transcription'
    | 'verified_primary_source';
};

export class FootballDocumentValidationError extends Error {
  constructor(
    message: string,
    readonly issues?: z.ZodIssue[],
  ) {
    super(message);
    this.name = 'FootballDocumentValidationError';
  }
}

const BLOCKED_SOURCE_TOKENS = [
  'basededadosdatabela1txt',
  'basededadospdf',
  'basededadoscsvdestruncadocsv',
  'listadejogadoresrowscsv',
  'listadejogadoresrowssql',
  'planilhapes2013ultimateeditorv541csv',
];

function normalizeGuardToken(value: string) {
  return value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function looksLikeCanonicalPlayerRosterRow(line: string) {
  if (line.length < 80) return false;
  const fields = [',', ';', '\t']
    .map((delimiter) => line.split(delimiter))
    .sort((left, right) => right.length - left.length)[0];

  if (fields.length < 30 || !/^\d{3,8}$/.test(fields[0]?.trim() ?? '')) {
    return false;
  }
  if (!/\p{L}/u.test(fields[1] ?? '')) return false;
  const numericTail = fields
    .slice(2)
    .filter((field) => /^\s*-?\d+(?:\.\d+)?\s*$/.test(field ?? '')).length;
  return numericTail >= 20;
}

function assertNotCanonicalPlayerRoster(value: {
  sourceUrl: string;
  title: string;
  sourceKind: string;
  content: string;
}) {
  const sourceIdentity = normalizeGuardToken(
    [value.sourceUrl, value.title, value.sourceKind].join(' '),
  );
  if (BLOCKED_SOURCE_TOKENS.some((token) => sourceIdentity.includes(token))) {
    throw new FootballDocumentValidationError(
      'Canonical player roster exports are not accepted by the document ingestion pipeline.',
    );
  }

  if (value.content.split(/\r?\n/).some(looksLikeCanonicalPlayerRosterRow)) {
    throw new FootballDocumentValidationError(
      'Canonical player attribute rows must use the dedicated canonical player workflow.',
    );
  }
}

function assertPublicHttpUrl(rawUrl: string) {
  const url = new URL(rawUrl);

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new FootballDocumentValidationError(
      'Source URL must use HTTP or HTTPS.',
    );
  }

  if (url.username || url.password) {
    throw new FootballDocumentValidationError(
      'Source URL must not contain credentials.',
    );
  }

  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const ipVersion = isIP(hostname);

  if (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname === 'metadata.google.internal' ||
    (ipVersion === 4 &&
      (hostname.startsWith('10.') ||
        hostname.startsWith('127.') ||
        hostname.startsWith('192.168.') ||
        /^172\.(1[6-9]|2\d|3[01])\./.test(hostname) ||
        hostname.startsWith('169.254.'))) ||
    (ipVersion === 6 &&
      (hostname === '::1' ||
        hostname.startsWith('fc') ||
        hostname.startsWith('fd') ||
        hostname.startsWith('fe80:')))
  ) {
    throw new FootballDocumentValidationError(
      'Private or loopback source URLs are not accepted.',
    );
  }

  url.hash = '';
  return url.toString();
}

export function normalizeFootballDocument(
  input: unknown,
): NormalizedFootballDocument {
  const parsed = FootballDocumentInputSchema.safeParse(input);

  if (!parsed.success) {
    throw new FootballDocumentValidationError(
      'Football document payload failed validation.',
      parsed.error.issues,
    );
  }

  const value = parsed.data;
  const sourceUrl = assertPublicHttpUrl(value.sourceUrl);
  assertNotCanonicalPlayerRoster({
    sourceUrl,
    title: value.title,
    sourceKind: value.sourceKind,
    content: value.content,
  });
  const relatedSources = value.relatedSources.map(assertPublicHttpUrl);

  if (
    value.referencePeriodStart &&
    value.referencePeriodEnd &&
    value.referencePeriodStart > value.referencePeriodEnd
  ) {
    throw new FootballDocumentValidationError(
      'referencePeriodStart must be on or before referencePeriodEnd.',
    );
  }

  const canonicalContent = value.content
    .normalize('NFC')
    .replace(/\r\n?/g, '\n');
  const hashInput = [
    sourceUrl,
    value.corpus,
    value.language.toLowerCase(),
    canonicalContent,
    ...(value.entityRecord ? [JSON.stringify(value.entityRecord)] : []),
  ].join('\n\u0000\n');
  const contentHash = createHash('sha256')
    .update(hashInput, 'utf8')
    .digest('hex');

  return {
    schemaVersion: 1,
    documentId: `football-doc:${contentHash}`,
    contentHash,
    sourceUrl,
    sourceProvider: value.sourceProvider,
    title: value.title,
    content: canonicalContent,
    language: value.language.toLowerCase(),
    corpus: value.corpus,
    sourceKind: value.sourceKind,
    collectedAt: new Date(value.collectedAt).toISOString(),
    historicalReferenceDate: value.historicalReferenceDate ?? null,
    referencePeriodStart: value.referencePeriodStart ?? null,
    referencePeriodEnd: value.referencePeriodEnd ?? null,
    relatedSources,
    ...(value.entityRecord ? { entityRecord: value.entityRecord } : {}),
    ...(value.curation ? { curation: value.curation } : {}),
    reliability: value.curation?.reliability ?? 'low',
    verificationStatus:
      value.curation?.verificationStatus ?? 'unverified_source_content',
  };
}
