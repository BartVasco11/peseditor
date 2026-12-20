import 'server-only';

import { createHash } from 'node:crypto';

import type { NormalizedFootballDocument } from '../ingestion/football-document';

const EMBEDDING_MODEL = 'jina-embeddings-v3';
const EMBEDDING_DIMENSIONS = 1024;
const EMBEDDING_BATCH_SIZE = 16;
const CHUNK_SIZE = 1500;
const CHUNK_OVERLAP = 180;
const QDRANT_COLLECTION = 'football_knowledge_v1';
const QDRANT_GAME_KNOWLEDGE_COLLECTION = 'pes_game_knowledge';
const PINECONE_NAMESPACE = 'game-knowledge';

type EmbeddingTask = 'retrieval.passage' | 'retrieval.query';

export type FootballVectorMatch = {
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
  source: 'qdrant' | 'pinecone' | 'qdrant_lexical';
};

type VectorConfig = {
  jinaKey: string;
  qdrantUrl?: string;
  qdrantKey?: string;
  pineconeHost?: string;
  pineconeKey?: string;
};

function normalizeBaseUrl(value?: string) {
  const trimmed = value?.trim().replace(/\/+$/, '');
  if (!trimmed) return undefined;
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function getConfig(): VectorConfig {
  return {
    jinaKey: process.env.JINA_API_KEY ?? '',
    qdrantUrl: normalizeBaseUrl(process.env.QDRANT_URL),
    qdrantKey: process.env.QDRANT_API_KEY,
    pineconeHost: normalizeBaseUrl(process.env.PINECONE_PES_DT04_HOST),
    pineconeKey: process.env.PINECONE_API_KEY,
  };
}

export function getFootballVectorReadiness() {
  const config = getConfig();
  return {
    embeddings: Boolean(config.jinaKey),
    qdrant: Boolean(config.jinaKey && config.qdrantUrl && config.qdrantKey),
    pinecone: Boolean(
      config.jinaKey && config.pineconeHost && config.pineconeKey,
    ),
  };
}

async function requestJson<T>(url: string, init: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...init,
    cache: 'no-store',
    signal: AbortSignal.timeout(30_000),
  });

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 500);
    throw new Error(
      `Vector provider request failed (${response.status}): ${detail}`,
    );
  }

  return (await response.json()) as T;
}

async function embed(
  texts: string[],
  task: EmbeddingTask,
): Promise<number[][]> {
  const { jinaKey } = getConfig();
  if (!jinaKey) throw new Error('JINA_API_KEY is not configured.');

  const result = await requestJson<{
    data?: Array<{ embedding?: number[] }>;
  }>('https://api.jina.ai/v1/embeddings', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${jinaKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: EMBEDDING_MODEL,
      task,
      dimensions: EMBEDDING_DIMENSIONS,
      input: texts,
    }),
  });

  const vectors = (result.data ?? []).map((item) => item.embedding ?? []);
  if (
    vectors.length !== texts.length ||
    vectors.some((vector) => vector.length !== EMBEDDING_DIMENSIONS)
  ) {
    throw new Error(
      'Jina returned an unexpected embedding count or dimension.',
    );
  }
  return vectors;
}

export function chunkFootballText(content: string): string[] {
  const normalized = content
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!normalized) return [];

  const chunks: string[] = [];
  let start = 0;
  while (start < normalized.length) {
    let end = Math.min(normalized.length, start + CHUNK_SIZE);
    if (end < normalized.length) {
      const boundary = normalized.lastIndexOf('\n', end);
      if (boundary > start + Math.floor(CHUNK_SIZE * 0.55)) end = boundary;
    }

    const chunk = normalized.slice(start, end).trim();
    if (chunk.length >= 40) chunks.push(chunk);
    if (end >= normalized.length) break;
    start = Math.max(start + 1, end - CHUNK_OVERLAP);
  }
  return chunks;
}

function stableUuid(value: string) {
  const hex = createHash('sha256')
    .update(value)
    .digest('hex')
    .slice(0, 32)
    .split('');
  hex[12] = '5';
  hex[16] = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const raw = hex.join('');
  return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20)}`;
}

export async function indexFootballDocumentVectors(document: {
  documentId: string;
  contentHash: string;
  sourceUrl: string;
  title: string;
  content: string;
  language: string;
  corpus: 'football_general' | 'football_knowledge' | 'football_games';
  sourceKind: string;
  sourceProvider: string;
  collectedAt: string;
  historicalReferenceDate: string | null;
  referencePeriodStart: string | null;
  referencePeriodEnd: string | null;
  curation?: NormalizedFootballDocument['curation'];
}) {
  const config = getConfig();
  const targetReady =
    document.corpus === 'football_games'
      ? Boolean(
          config.pineconeHost &&
            config.pineconeKey &&
            config.qdrantUrl &&
            config.qdrantKey,
        )
      : Boolean(config.qdrantUrl && config.qdrantKey);

  if (!config.jinaKey || !targetReady) {
    return {
      indexed: false,
      reason: 'vector_provider_not_configured' as const,
      chunks: 0,
    };
  }

  const chunks = chunkFootballText(document.content);
  if (chunks.length === 0) {
    return {
      indexed: false,
      reason: 'empty_after_chunking' as const,
      chunks: 0,
    };
  }

  const vectors: number[][] = [];
  for (let start = 0; start < chunks.length; start += EMBEDDING_BATCH_SIZE) {
    vectors.push(
      ...(await embed(
        chunks.slice(start, start + EMBEDDING_BATCH_SIZE),
        'retrieval.passage',
      )),
    );
  }

  const records = chunks.map((content, chunkIndex) => ({
    id:
      document.corpus === 'football_games'
        ? `${document.documentId}:${chunkIndex}`
        : stableUuid(`${document.documentId}:${chunkIndex}`),
    content,
    chunkIndex,
    vector: vectors[chunkIndex],
  }));

  if (document.corpus !== 'football_games') {
    await requestJson(
      `${config.qdrantUrl}/collections/${QDRANT_COLLECTION}/points?wait=true`,
      {
        method: 'PUT',
        headers: {
          'api-key': config.qdrantKey as string,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          points: records.map((record) => ({
            id: record.id,
            vector: record.vector,
            payload: {
              text: record.content,
              content: record.content,
              title: document.title,
              title_path: [document.title],
              source_url: document.sourceUrl,
              source_provider: document.sourceProvider,
              source_kind: document.sourceKind,
              language: document.language,
              corpus: document.corpus,
              content_hash: document.contentHash,
              chunk_index: record.chunkIndex,
              embedding_model: EMBEDDING_MODEL,
              embedding_dimensions: EMBEDDING_DIMENSIONS,
              collected_at: document.collectedAt,
              historical_reference_date: document.historicalReferenceDate,
              reference_period_start: document.referencePeriodStart,
              reference_period_end: document.referencePeriodEnd,
              verification_status: 'unverified_source_content',
              reliability: 'low',
              curation: document.curation ?? null,
              curation_status: document.curation?.reviewStatus ?? null,
              source_tiers: document.curation?.sourceTiers ?? [],
              capture_completeness:
                document.curation?.captureCompleteness ?? null,
            },
          })),
        }),
      },
    );
  } else {
    await requestJson(`${config.pineconeHost}/vectors/upsert`, {
      method: 'POST',
      headers: {
        'Api-Key': config.pineconeKey as string,
        'X-Pinecone-API-Version': '2025-04',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        namespace: PINECONE_NAMESPACE,
        vectors: records.map((record) => ({
          id: record.id,
          values: record.vector,
          metadata: {
            text: record.content,
            title: document.title,
            title_path: document.title,
            source_url: document.sourceUrl,
            source_provider: document.sourceProvider,
            source_kind: document.sourceKind,
            language: document.language,
            corpus: document.corpus,
            content_hash: document.contentHash,
            chunk_index: record.chunkIndex,
            embedding_model: EMBEDDING_MODEL,
            embedding_dimensions: EMBEDDING_DIMENSIONS,
            collected_at: document.collectedAt,
            verification_status: 'unverified_source_content',
            reliability: 'low',
            curation_json: JSON.stringify(document.curation ?? null),
            curation_review_status:
              document.curation?.reviewStatus ?? 'not_provided',
            capture_completeness: document.curation?.captureCompleteness ?? '',
            queue_status: document.curation?.queueStatus ?? '',
            suggested_route: document.curation?.suggestedRoute ?? '',
            source_document: document.curation?.sourceDocument ?? '',
            source_paragraphs_json: JSON.stringify(
              document.curation?.sourceParagraphs ?? [],
            ),
            capture_method: document.curation?.captureMethod ?? '',
            ...(document.curation?.sourceTiers?.length
              ? { source_tiers: document.curation.sourceTiers }
              : {}),
            ...(document.curation?.reviewFlags?.length
              ? { review_flags: document.curation.reviewFlags }
              : {}),
          },
        })),
      }),
    });
  }

  if (document.corpus === 'football_games') {
    await requestJson(
      `${config.qdrantUrl}/collections/${QDRANT_GAME_KNOWLEDGE_COLLECTION}/points?wait=true`,
      {
        method: 'PUT',
        headers: {
          'api-key': config.qdrantKey as string,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          points: records.map((record) => ({
            id: stableUuid(record.id),
            vector: record.vector,
            payload: {
              text: record.content,
              content: record.content,
              title: document.title,
              title_path: [document.title],
              source_url: document.sourceUrl,
              source_provider: document.sourceProvider,
              source_kind: document.sourceKind,
              language: document.language,
              corpus: document.corpus,
              content_hash: document.contentHash,
              chunk_index: record.chunkIndex,
              embedding_model: EMBEDDING_MODEL,
              embedding_dimensions: EMBEDDING_DIMENSIONS,
              collected_at: document.collectedAt,
              verification_status: 'unverified_source_content',
              reliability: 'low',
              curation: document.curation ?? null,
              curation_status: document.curation?.reviewStatus ?? null,
              source_tiers: document.curation?.sourceTiers ?? [],
              capture_completeness:
                document.curation?.captureCompleteness ?? null,
            },
          })),
        }),
      },
    );
  }

  return { indexed: true, reason: null, chunks: chunks.length };
}

export async function searchFootballLexical(
  query: string,
  limit = 5,
): Promise<FootballVectorMatch[]> {
  const config = getConfig();
  if (!config.qdrantUrl || !config.qdrantKey) return [];

  const stopWords = new Set([
    'pes',
    'pc',
    'the',
    'and',
    'for',
    'with',
    'from',
    'what',
    'how',
    'does',
    'do',
    'of',
    'in',
    'on',
    'to',
    'is',
    'are',
    'be',
    'player',
    'players',
    'football',
    'abbreviation',
    'abbreviations',
  ]);
  const tokens = [
    ...new Set(
      (
        query
          .normalize('NFKC')
          .toLowerCase()
          .match(/[\p{L}\p{N}]{2,}/gu) ?? []
      ).filter((token) => token.length >= 3 && !stopWords.has(token)),
    ),
  ].slice(0, 6);
  if (tokens.length === 0) return [];

  const safeLimit = Math.min(10, Math.max(1, Math.floor(limit)));
  const collections = [
    'pes_language_lexical_v1',
    'football_knowledge_v1',
    QDRANT_GAME_KNOWLEDGE_COLLECTION,
  ] as const;
  const tasks = tokens.flatMap((token) =>
    collections.map((collection) =>
      requestJson<{
        result?: {
          points?: Array<{
            id: string | number;
            payload?: Record<string, unknown>;
          }>;
        };
      }>(`${config.qdrantUrl}/collections/${collection}/points/scroll`, {
        method: 'POST',
        headers: {
          'api-key': config.qdrantKey as string,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          filter: {
            must: [
              { key: 'content', match: { text: token } },
              {
                key: 'curation_status',
                match: { value: 'approved_for_ingestion' },
              },
            ],
          },
          limit: Math.min(100, safeLimit * 20),
          with_payload: true,
          with_vector: false,
        }),
      }).then((result) =>
        (result.result?.points ?? []).flatMap((point) => {
          const payload = point.payload ?? {};
          const content = String(payload.content ?? payload.text ?? '');
          if (!content) return [];
          const normalized = content.normalize('NFKC').toLowerCase();
          const hitCount = tokens.filter((token) =>
            normalized.includes(token),
          ).length;
          if (hitCount < Math.min(2, tokens.length)) return [];
          const frequency = tokens.reduce((total, token) => {
            return total + Math.max(0, normalized.split(token).length - 1);
          }, 0);
          const sourcePath =
            typeof payload.source_path === 'string'
              ? payload.source_path
              : null;
          const sourceUrl =
            typeof payload.source_url === 'string'
              ? payload.source_url
              : Array.isArray(payload.source_urls) &&
                  typeof payload.source_urls[0] === 'string'
                ? payload.source_urls[0]
                : sourcePath &&
                    (sourcePath.startsWith('https://') ||
                      sourcePath.startsWith('http://'))
                  ? sourcePath
                  : null;
          return [
            {
              chunk_id: String(point.id),
              chunk_index: Number(payload.chunk_index ?? 0),
              content,
              language:
                typeof payload.language === 'string' ? payload.language : null,
              title_path: Array.isArray(payload.title_path)
                ? payload.title_path.map(String)
                : typeof payload.title === 'string'
                  ? [payload.title]
                  : null,
              source_url: sourceUrl,
              curation_status:
                typeof payload.curation_status === 'string'
                  ? payload.curation_status
                  : typeof payload.verification_status === 'string'
                    ? payload.verification_status
                    : null,
              source_tiers: Array.isArray(payload.source_tiers)
                ? payload.source_tiers.map(String)
                : null,
              capture_completeness:
                typeof payload.capture_completeness === 'string'
                  ? payload.capture_completeness
                  : null,
              score: hitCount + Math.log1p(frequency) * 0.1,
              source: 'qdrant_lexical' as const,
            },
          ];
        }),
      ),
    ),
  );

  const settled = await Promise.allSettled(tasks);
  for (const result of settled) {
    if (result.status === 'rejected') {
      console.error(
        'Qdrant lexical retrieval failed.',
        result.reason instanceof Error
          ? result.reason.message
          : 'Unknown Qdrant error.',
      );
    }
  }
  const unique = new Map<string, FootballVectorMatch>();
  for (const match of settled.flatMap((result) =>
    result.status === 'fulfilled' ? result.value : [],
  )) {
    const previous = unique.get(match.chunk_id);
    if (!previous || match.score > previous.score) {
      unique.set(match.chunk_id, match);
    }
  }

  return [...unique.values()]
    .sort((left, right) => right.score - left.score)
    .slice(0, safeLimit);
}

export async function searchFootballVectors(
  query: string,
  limit = 5,
): Promise<FootballVectorMatch[]> {
  const config = getConfig();
  if (!config.jinaKey) return [];

  const [queryVector] = await embed([query], 'retrieval.query');
  const safeLimit = Math.min(10, Math.max(1, Math.floor(limit)));
  const tasks: Promise<FootballVectorMatch[]>[] = [];

  if (config.qdrantUrl && config.qdrantKey) {
    tasks.push(
      requestJson<{
        result?: {
          points?: Array<{
            id: string;
            score: number;
            payload?: Record<string, unknown>;
          }>;
        };
      }>(`${config.qdrantUrl}/collections/${QDRANT_COLLECTION}/points/query`, {
        method: 'POST',
        headers: {
          'api-key': config.qdrantKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          query: queryVector,
          limit: safeLimit,
          filter: {
            must: [
              {
                key: 'curation_status',
                match: { value: 'approved_for_ingestion' },
              },
            ],
          },
          with_payload: true,
        }),
      }).then((result) =>
        (result.result?.points ?? []).map((point) => ({
          chunk_id: point.id,
          chunk_index: Number(point.payload?.chunk_index ?? 0),
          content: String(
            point.payload?.text ??
              point.payload?.content ??
              point.payload?.full_text ??
              '',
          ),
          language:
            typeof point.payload?.language === 'string'
              ? point.payload.language
              : null,
          title_path: Array.isArray(point.payload?.title_path)
            ? point.payload.title_path.map(String)
            : typeof point.payload?.title === 'string'
              ? [point.payload.title]
              : null,
          source_url:
            typeof point.payload?.source_url === 'string'
              ? point.payload.source_url
              : Array.isArray(point.payload?.source_urls) &&
                  typeof point.payload.source_urls[0] === 'string'
                ? point.payload.source_urls[0]
                : typeof point.payload?.source_path === 'string'
                  ? point.payload.source_path
                  : null,
          curation_status:
            typeof point.payload?.curation_status === 'string'
              ? point.payload.curation_status
              : null,
          source_tiers: Array.isArray(point.payload?.source_tiers)
            ? point.payload.source_tiers.map(String)
            : null,
          capture_completeness:
            typeof point.payload?.capture_completeness === 'string'
              ? point.payload.capture_completeness
              : null,
          score: Number(point.score),
          source: 'qdrant' as const,
        })),
      ),
    );
  }

  if (config.pineconeHost && config.pineconeKey) {
    tasks.push(
      requestJson<{
        matches?: Array<{
          id: string;
          score?: number;
          metadata?: Record<string, unknown>;
        }>;
      }>(`${config.pineconeHost}/query`, {
        method: 'POST',
        headers: {
          'Api-Key': config.pineconeKey,
          'X-Pinecone-API-Version': '2025-04',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          vector: queryVector,
          topK: safeLimit,
          namespace: PINECONE_NAMESPACE,
          filter: {
            curation_review_status: { $eq: 'approved_for_ingestion' },
          },
          includeMetadata: true,
        }),
      }).then((result) =>
        (result.matches ?? []).map((match) => ({
          chunk_id: match.id,
          chunk_index: Number(match.metadata?.chunk_index ?? 0),
          content: String(
            match.metadata?.text ?? match.metadata?.content ?? '',
          ),
          language:
            typeof match.metadata?.language === 'string'
              ? match.metadata.language
              : null,
          title_path:
            typeof match.metadata?.title_path === 'string'
              ? [match.metadata.title_path]
              : typeof match.metadata?.title === 'string'
                ? [match.metadata.title]
                : null,
          source_url:
            typeof match.metadata?.source_url === 'string'
              ? match.metadata.source_url
              : typeof match.metadata?.source_path === 'string'
                ? match.metadata.source_path
                : null,
          curation_status:
            typeof match.metadata?.curation_review_status === 'string'
              ? match.metadata.curation_review_status
              : null,
          source_tiers: Array.isArray(match.metadata?.source_tiers)
            ? match.metadata.source_tiers.map(String)
            : null,
          capture_completeness:
            typeof match.metadata?.capture_completeness === 'string'
              ? match.metadata.capture_completeness
              : null,
          score: Number(match.score ?? 0),
          source: 'pinecone' as const,
        })),
      ),
    );
  }

  const settled = await Promise.allSettled(tasks);
  for (const result of settled) {
    if (result.status === 'rejected') {
      console.error(
        'A football vector destination failed.',
        result.reason instanceof Error
          ? result.reason.message
          : 'Unknown provider error.',
      );
    }
  }
  return settled
    .filter(
      (result): result is PromiseFulfilledResult<FootballVectorMatch[]> =>
        result.status === 'fulfilled',
    )
    .flatMap((result) => result.value);
}
