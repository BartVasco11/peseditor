import 'server-only';

import postgres from 'postgres';

import {
  searchFootballLexical,
  searchFootballVectors,
  type FootballVectorMatch,
} from './football-vector';
import { isApprovedFootballSourceStatus } from '../ingestion/curation-policy';

export type FootballChunk = {
  chunk_id: string;
  chunk_index: number;
  content: string;
  language: string | null;
  title_path: string[] | null;
  source_url: string | null;
  curation_status: string | null;
  source_tiers: string[] | null;
  capture_completeness: string | null;
  score: number;
  sources: string[];
};

type LexicalChunk = Omit<FootballChunk, 'sources'>;

let client: ReturnType<typeof postgres> | undefined;

function getClient() {
  const connectionString = process.env.PES_NEON_FTS_DATABASE_URL;
  if (!connectionString) return null;

  if (!client) {
    client = postgres(connectionString, {
      max: 1,
      connect_timeout: 10,
      idle_timeout: 20,
      prepare: false,
      connection: { application_name: 'peseditor-football-rag' },
    });
  }

  return client;
}

function buildTsQuery(input: string) {
  const tokens = input.normalize('NFKC').match(/[\p{L}\p{N}]{2,}/gu) ?? [];
  const stopwords = new Set([
    'the',
    'and',
    'for',
    'with',
    'that',
    'this',
    'how',
    'what',
    'why',
    'when',
    'where',
    'can',
    'could',
    'would',
    'should',
    'de',
    'da',
    'do',
    'das',
    'dos',
    'e',
    'ou',
    'em',
    'no',
    'na',
    'nos',
    'nas',
    'para',
    'por',
    'com',
    'sem',
    'que',
    'um',
    'uma',
    'uns',
    'umas',
    'ao',
    'aos',
    'as',
    'os',
    'o',
    'a',
  ]);
  const uniqueTokens = [
    ...new Set(
      tokens
        .map((token) => token.toLowerCase())
        .filter(
          (token) =>
            !stopwords.has(token) &&
            (/[\p{L}]/u.test(token) ? token.length >= 3 : token.length >= 2),
        ),
    ),
  ].slice(0, 12);
  return uniqueTokens.map((token) => `${token}:*`).join(' | ');
}

async function searchLexical(
  input: string,
  limit: number,
): Promise<LexicalChunk[]> {
  const tsQuery = buildTsQuery(input);
  const sql = getClient();
  if (!tsQuery || !sql) return [];

  const rows = (await sql`
    SELECT
      chunk_id,
      chunk_index,
      content,
      language,
      title_path,
      source_url,
      curation_status,
      source_tiers,
      capture_completeness,
      ts_rank_cd(search_vector, to_tsquery('simple', ${tsQuery}))::float8 AS score
    FROM football_rag.approved_chunks
    WHERE curation_status = 'approved_for_ingestion'
      AND search_vector @@ to_tsquery('simple', ${tsQuery})
    ORDER BY score DESC, chunk_id
    LIMIT ${limit}
  `) as unknown as LexicalChunk[];

  return rows;
}

function sourceTierMultiplier(sourceTiers: string[] | null) {
  const tiers = new Set((sourceTiers ?? []).map((tier) => tier.toLowerCase()));
  if (tiers.has('primary_reference')) return 1.2;
  if (tiers.has('secondary_reference')) return 0.9;
  return 1;
}

function contentKey(content: string) {
  return content.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

export async function searchFootballKnowledge(
  input: string,
  limit = 5,
): Promise<FootballChunk[]> {
  const safeLimit = Math.min(10, Math.max(1, Math.floor(limit)));
  const [lexicalResult, qdrantLexicalResult, vectorResult] =
    await Promise.allSettled([
      searchLexical(input, safeLimit * 2),
      searchFootballLexical(input, safeLimit * 2),
      searchFootballVectors(input, safeLimit * 2),
    ]);

  if (lexicalResult.status === 'rejected') {
    console.error(
      'Football lexical retrieval failed.',
      lexicalResult.reason instanceof Error
        ? lexicalResult.reason.message
        : 'Unknown database error.',
    );
  }
  if (qdrantLexicalResult.status === 'rejected') {
    console.error(
      'Qdrant lexical retrieval failed.',
      qdrantLexicalResult.reason instanceof Error
        ? qdrantLexicalResult.reason.message
        : 'Unknown lexical retrieval error.',
    );
  }
  if (vectorResult.status === 'rejected') {
    console.error(
      'Football vector retrieval failed.',
      vectorResult.reason instanceof Error
        ? vectorResult.reason.message
        : 'Unknown vector error.',
    );
  }

  const isApproved = (row: Pick<FootballChunk, 'curation_status'>) =>
    isApprovedFootballSourceStatus(row.curation_status);
  const lexical = (
    lexicalResult.status === 'fulfilled' ? lexicalResult.value : []
  ).filter(isApproved);
  const qdrantLexical = (
    qdrantLexicalResult.status === 'fulfilled' ? qdrantLexicalResult.value : []
  ).filter(isApproved);
  const vectors = (
    vectorResult.status === 'fulfilled' ? vectorResult.value : []
  ).filter(isApproved);
  const fused = new Map<string, FootballChunk & { fusionScore: number }>();

  const add = (
    row: Omit<FootballChunk, 'sources'>,
    source: string,
    rank: number,
  ) => {
    const key = contentKey(row.content) || `${source}:${row.chunk_id}`;
    const existing = fused.get(key);
    const contribution = sourceTierMultiplier(row.source_tiers) / (60 + rank);

    if (existing) {
      existing.fusionScore += contribution;
      if (!existing.sources.includes(source)) existing.sources.push(source);
      if (!existing.source_url && row.source_url)
        existing.source_url = row.source_url;
      if (!existing.curation_status && row.curation_status)
        existing.curation_status = row.curation_status;
      if (!existing.source_tiers?.length && row.source_tiers?.length)
        existing.source_tiers = row.source_tiers;
      if (!existing.capture_completeness && row.capture_completeness)
        existing.capture_completeness = row.capture_completeness;
      return;
    }

    fused.set(key, {
      ...row,
      score: contribution,
      sources: [source],
      fusionScore: contribution,
    });
  };

  lexical.forEach((row, index) => add(row, 'neon_fts', index + 1));
  qdrantLexical.forEach((row, index) => add(row, 'qdrant_lexical', index + 1));

  const vectorSources = [
    'qdrant_cohere',
    'qdrant_mistral',
    'qdrant',
    'qdrant_game',
    'pinecone',
    'weaviate',
  ] as const;
  for (const source of vectorSources) {
    const ranked = vectors
      .filter((row) => row.source === source)
      .sort((left, right) => right.score - left.score);
    ranked.forEach((row, index) =>
      add(row as FootballVectorMatch, source, index + 1),
    );
  }

  return [...fused.values()]
    .sort((left, right) => right.fusionScore - left.fusionScore)
    .slice(0, safeLimit)
    .map(({ fusionScore, ...row }) => ({
      ...row,
      score: Number(fusionScore.toFixed(8)),
    }));
}
