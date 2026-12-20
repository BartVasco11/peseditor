import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { z } from 'zod';

const sourceProviders = [
  'firecrawl',
  'jina',
  'tavily',
  'scrapingbee',
  'manual',
] as const;
const corpora = [
  'football_general',
  'football_knowledge',
  'football_games',
  'football_players',
  'football_staff',
  'football_clubs',
  'football_national_teams',
  'football_organizations',
  'football_competitions',
] as const;

const FootballDocumentInputSchema = z.object({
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
  reliability: 'low';
  verificationStatus: 'unverified_source_content';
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
    reliability: 'low',
    verificationStatus: 'unverified_source_content',
  };
}
