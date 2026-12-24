import 'server-only';

import { createHash } from 'node:crypto';

import type { NormalizedFootballDocument } from '../ingestion/football-document';
import {
  ProviderCooldownRegistry,
  VectorProviderHttpError,
  parseRetryAfterMs,
} from './provider-health';

const EMBEDDING_MODEL = 'jina-embeddings-v3';
const COHERE_EMBEDDING_MODEL = 'embed-multilingual-v3.0';
const MISTRAL_EMBEDDING_MODEL = 'mistral-embed';
const QDRANT_MISTRAL_COLLECTION = 'football_knowledge_mistral_v1';
const EMBEDDING_DIMENSIONS = 1024;
const QDRANT_COHERE_COLLECTION = 'football_knowledge_cohere_v1';
const EMBEDDING_BATCH_SIZE = 16;
const CHUNK_SIZE = 1500;
const CHUNK_OVERLAP = 180;
const QDRANT_COLLECTION = 'football_knowledge_v1';
const QDRANT_GAME_KNOWLEDGE_COLLECTION = 'pes_game_knowledge';
const PINECONE_NAMESPACE = 'game-knowledge';
const PINECONE_MISTRAL_NAMESPACE = 'game-knowledge-mistral-v1';
const WEAVIATE_CLASS = 'FootballKnowledgeIndex';

type EmbeddingTask = 'retrieval.passage' | 'retrieval.query';

export type FootballVectorIndexResult = {
  indexed: boolean;
  reason: string | null;
  chunks: number;
  provider?: 'qdrant' | 'pinecone' | 'weaviate' | 'none';
  intendedProvider?: 'qdrant' | 'pinecone';
  crossIndexed?: string[];
  transferStatus?: 'complete' | 'pending';
  embeddingModel?: string;
  totalChunks?: number;
  nextChunk?: number;
  complete?: boolean;
};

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
  source:
    | 'qdrant'
    | 'qdrant_game'
    | 'qdrant_cohere'
    | 'qdrant_mistral'
    | 'pinecone'
    | 'qdrant_lexical'
    | 'weaviate';
};

type VectorConfig = {
  jinaKey: string;
  cohereKey: string;
  mistralKey: string;
  qdrantUrl?: string;
  qdrantKey?: string;
  pineconeHost?: string;
  pineconeKey?: string;
  weaviateUrl?: string;
  weaviateKey?: string;
};

const providerCooldowns = new ProviderCooldownRegistry();

function providerCanBeCalled(provider: string) {
  return providerCooldowns.canCall(provider);
}

function recordProviderFailure(provider: string, error: unknown) {
  const status = error instanceof VectorProviderHttpError ? error.status : null;
  const retryAfterMs =
    error instanceof VectorProviderHttpError ? error.retryAfterMs : null;
  const cooldownMs = providerCooldowns.recordFailure(
    provider,
    status,
    retryAfterMs,
  );
  console.warn(
    '[pes-rag-provider-cooldown]',
    JSON.stringify({
      provider,
      status,
      cooldownMs,
      reason:
        status === 402
          ? 'billing_or_quota'
          : status === 429
            ? 'rate_limited'
            : status === 401 || status === 403
              ? 'authentication_or_permission'
              : status !== null && status >= 500
                ? 'provider_server_error'
                : 'network_or_unknown',
    }),
  );
}
function normalizeBaseUrl(value?: string) {
  const trimmed = value?.trim().replace(/\/+$/, '');
  if (!trimmed) return undefined;
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

function getConfig(): VectorConfig {
  return {
    jinaKey: process.env.JINA_API_KEY ?? '',
    cohereKey: process.env.COHERE_API_KEY ?? '',
    mistralKey: process.env.MISTRAL_API_KEY ?? '',
    qdrantUrl: normalizeBaseUrl(process.env.QDRANT_URL),
    qdrantKey: process.env.QDRANT_API_KEY,
    pineconeHost: normalizeBaseUrl(process.env.PINECONE_PES_DT04_HOST),
    pineconeKey: process.env.PINECONE_API_KEY,
    weaviateUrl: normalizeBaseUrl(process.env.WEAVIATE_URL),
    weaviateKey: process.env.WEAVIATE_API_KEY,
  };
}

export function getFootballVectorReadiness() {
  const config = getConfig();
  return {
    embeddings: Boolean(
      config.jinaKey || config.cohereKey || config.mistralKey,
    ),
    mistral: Boolean(config.mistralKey),
    qdrant: Boolean(
      (config.jinaKey || config.cohereKey || config.mistralKey) &&
        config.qdrantUrl &&
        config.qdrantKey,
    ),
    pinecone: Boolean(
      config.jinaKey && config.pineconeHost && config.pineconeKey,
    ),
    weaviate: Boolean(
      (config.jinaKey || config.cohereKey || config.mistralKey) &&
        config.weaviateUrl &&
        config.weaviateKey,
    ),
    weaviateSearch: Boolean(
      (config.jinaKey || config.cohereKey || config.mistralKey) &&
        config.weaviateUrl &&
        config.weaviateKey,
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
    const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
    throw new VectorProviderHttpError(response.status, retryAfterMs);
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

async function embedCohere(
  texts: string[],
  task: EmbeddingTask,
): Promise<number[][]> {
  const { cohereKey } = getConfig();
  if (!cohereKey) throw new Error('COHERE_API_KEY is not configured.');

  const result = await requestJson<{
    embeddings?: { float?: number[][] };
  }>('https://api.cohere.com/v2/embed', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cohereKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: COHERE_EMBEDDING_MODEL,
      texts,
      input_type:
        task === 'retrieval.passage' ? 'search_document' : 'search_query',
      embedding_types: ['float'],
    }),
  });

  const vectors = result.embeddings?.float ?? [];
  if (
    vectors.length !== texts.length ||
    vectors.some((vector) => vector.length !== EMBEDDING_DIMENSIONS)
  ) {
    throw new Error(
      'Cohere returned an unexpected embedding count or dimension.',
    );
  }
  return vectors;
}

async function requestNoContent(url: string, init: RequestInit) {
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

async function upsertWeaviateChunk(
  config: VectorConfig,
  input: {
    id: string;
    content: string;
    chunkIndex: number;
    vector: number[];
    embeddingModel: string;
  },
  document: NormalizedFootballDocument,
) {
  if (!config.weaviateUrl || !config.weaviateKey) {
    throw new Error('WEAVIATE_URL and WEAVIATE_API_KEY are required.');
  }

  const curation = document.curation;
  const properties: Record<string, unknown> = {
    recordType: 'source_chunk',
    recordId: `source:${document.documentId}:${input.chunkIndex}`,
    documentId: document.documentId,
    chunkId: input.id,
    chunkIndex: input.chunkIndex,
    sourceUrl: document.sourceUrl,
    sourceTitle: document.title,
    corpus: document.corpus,
    sourceKind: document.sourceKind,
    language: document.language,
    chunkText: input.content,
    embeddingModel: input.embeddingModel,
    contentHash: document.contentHash,
    sourceTiers: curation?.sourceTiers ?? [],
    reviewStatus: curation?.reviewStatus ?? 'pending_review',
    captureCompleteness: curation?.captureCompleteness ?? '',
    curatorialUse: curation?.curatorialUse ?? '',
    sourceDocument: curation?.sourceDocument ?? '',
    sourceParagraphs: curation?.sourceParagraphs ?? [],
    collectedAt: document.collectedAt,
    verificationStatus: document.verificationStatus,
    reliability: document.reliability,
    sourceProvider: document.sourceProvider,
    captureMethod: curation?.captureMethod ?? '',
    suggestedRoute: curation?.suggestedRoute ?? '',
    reviewFlags: curation?.reviewFlags ?? [],
    relatedSources: document.relatedSources ?? [],
  };

  if (document.historicalReferenceDate) {
    properties.historicalReferenceDate = document.historicalReferenceDate;
  }
  if (document.referencePeriodStart) {
    properties.referencePeriodStart = document.referencePeriodStart.includes(
      'T',
    )
      ? document.referencePeriodStart
      : `${document.referencePeriodStart}T00:00:00Z`;
  }
  if (document.referencePeriodEnd) {
    properties.referencePeriodEnd = document.referencePeriodEnd.includes('T')
      ? document.referencePeriodEnd
      : `${document.referencePeriodEnd}T23:59:59Z`;
  }

  const body = JSON.stringify({
    class: WEAVIATE_CLASS,
    id: input.id,
    properties,
    vector: input.vector,
  });
  const headers = {
    Authorization: `Bearer ${config.weaviateKey}`,
    'Content-Type': 'application/json',
  };
  const objectUrl = `${config.weaviateUrl}/v1/objects/${WEAVIATE_CLASS}/${input.id}`;

  try {
    await requestNoContent(objectUrl, {
      method: 'PUT',
      headers,
      body,
    });
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('(404)')) {
      throw error;
    }
    await requestNoContent(`${config.weaviateUrl}/v1/objects`, {
      method: 'POST',
      headers,
      body,
    });
  }
}

async function indexWeaviateChunks(
  document: NormalizedFootballDocument,
  records: Array<{
    id: string;
    content: string;
    chunkIndex: number;
    vector: number[];
    embeddingModel: string;
  }>,
  config: VectorConfig,
) {
  let nextIndex = 0;
  const workerCount = Math.min(8, records.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < records.length) {
      const index = nextIndex;
      nextIndex += 1;
      await upsertWeaviateChunk(config, records[index], document);
    }
  });
  await Promise.all(workers);
}

async function embedMistral(texts: string[]): Promise<number[][]> {
  const { mistralKey } = getConfig();
  if (!mistralKey) throw new Error('MISTRAL_API_KEY is not configured.');

  const result = await requestJson<{
    data?: Array<{ embedding?: number[] }>;
  }>('https://api.mistral.ai/v1/embeddings', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${mistralKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: MISTRAL_EMBEDDING_MODEL,
      input: texts,
    }),
  });

  const vectors = (result.data ?? []).map((item) => item.embedding ?? []);
  if (
    vectors.length !== texts.length ||
    vectors.some((vector) => vector.length !== EMBEDDING_DIMENSIONS)
  ) {
    throw new Error(
      'Mistral returned an unexpected embedding count or dimension.',
    );
  }
  return vectors;
}

async function indexWeaviateSourceDocument(
  document: NormalizedFootballDocument,
  chunks: string[],
  config: VectorConfig,
) {
  if (
    !config.weaviateUrl ||
    !config.weaviateKey ||
    !(config.mistralKey || config.cohereKey || config.jinaKey)
  ) return false;

  const providers: Array<{
    name: 'mistral' | 'cohere' | 'jina';
    key: string | undefined;
    model: string;
    embedBatch: (batch: string[]) => Promise<number[][]>;
  }> = [
    {
      name: 'mistral',
      key: config.mistralKey,
      model: MISTRAL_EMBEDDING_MODEL,
      embedBatch: async (batch) => embedMistral(batch),
    },
    {
      name: 'cohere',
      key: config.cohereKey,
      model: COHERE_EMBEDDING_MODEL,
      embedBatch: async (batch) => embedCohere(batch, 'retrieval.passage'),
    },
    {
      name: 'jina',
      key: config.jinaKey,
      model: EMBEDDING_MODEL,
      embedBatch: async (batch) => embed(batch, 'retrieval.passage'),
    },
  ];

  for (const provider of providers) {
    if (!provider.key || !providerCanBeCalled(provider.name)) continue;
    try {
      const vectors: number[][] = [];
      for (let start = 0; start < chunks.length; start += EMBEDDING_BATCH_SIZE) {
        vectors.push(...(await provider.embedBatch(
          chunks.slice(start, start + EMBEDDING_BATCH_SIZE),
        )));
      }
      const records = chunks.map((content, chunkIndex) => ({
        id: stableUuid(`${document.documentId}:${chunkIndex}`),
        content,
        chunkIndex,
        vector: vectors[chunkIndex],
        embeddingModel: provider.model,
      }));
      await indexWeaviateChunks(document, records, config);
      return true;
    } catch (error) {
      recordProviderFailure(provider.name, error);
      console.error(
        'Weaviate embedding provider failed; trying the next provider.',
        {
          provider: provider.name,
          status: error instanceof VectorProviderHttpError ? error.status : null,
        },
      );
    }
  }
  return false;
}

export async function indexFootballDocumentMistralWeaviateOnly(
  document: NormalizedFootballDocument,
  options: { startChunk?: number; maxChunks?: number } = {},
): Promise<FootballVectorIndexResult> {
  const config = getConfig();
  if (!config.mistralKey || !config.weaviateUrl || !config.weaviateKey) {
    throw new Error(
      'MISTRAL_API_KEY, WEAVIATE_URL and WEAVIATE_API_KEY are required for the Mistral Weaviate backfill.',
    );
  }

  const allChunks = chunkFootballText(document.content);
  if (allChunks.length === 0) {
    return {
      indexed: false,
      reason: 'empty_after_chunking',
      chunks: 0,
      totalChunks: 0,
      nextChunk: 0,
      complete: false,
      provider: 'none',
      transferStatus: 'pending',
    };
  }

  const startChunk = Math.min(
    allChunks.length,
    Math.max(0, Math.floor(options.startChunk ?? 0)),
  );
  const endChunk =
    options.maxChunks && options.maxChunks > 0
      ? Math.min(allChunks.length, startChunk + Math.floor(options.maxChunks))
      : allChunks.length;
  const chunks = allChunks.slice(startChunk, endChunk);
  if (chunks.length === 0) {
    return {
      indexed: true,
      reason: 'weaviate_mistral_indexed',
      chunks: 0,
      totalChunks: allChunks.length,
      nextChunk: startChunk,
      complete: startChunk >= allChunks.length,
      provider: 'weaviate',
      embeddingModel: MISTRAL_EMBEDDING_MODEL,
      transferStatus: startChunk >= allChunks.length ? 'complete' : 'pending',
    };
  }

  try {
    const vectors: number[][] = [];
    for (let start = 0; start < chunks.length; start += EMBEDDING_BATCH_SIZE) {
      if (start > 0) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      vectors.push(
        ...(await embedMistral(
          chunks.slice(start, start + EMBEDDING_BATCH_SIZE),
        )),
      );
    }

    const records = chunks.map((content, localIndex) => {
      const chunkIndex = startChunk + localIndex;
      return {
        id: stableUuid(`${document.documentId}:${chunkIndex}`),
        content,
        chunkIndex,
        vector: vectors[localIndex],
        embeddingModel: MISTRAL_EMBEDDING_MODEL,
      };
    });
    await indexWeaviateChunks(document, records, config);

    const nextChunk = startChunk + chunks.length;
    const complete = nextChunk >= allChunks.length;
    return {
      indexed: true,
      reason: 'weaviate_mistral_indexed',
      chunks: chunks.length,
      totalChunks: allChunks.length,
      nextChunk,
      complete,
      provider: 'weaviate',
      embeddingModel: MISTRAL_EMBEDDING_MODEL,
      transferStatus: complete ? 'complete' : 'pending',
    };
  } catch (error) {
    recordProviderFailure('mistral', error);
    throw error;
  }
}

export async function indexFootballDocumentVectors(
  document: NormalizedFootballDocument,
): Promise<FootballVectorIndexResult> {
  const config = getConfig();

  if (
    document.corpus === 'football_players' ||
    document.corpus === 'football_staff'
  ) {
    const chunks = chunkFootballText(document.content);
    if (chunks.length === 0) {
      return {
        indexed: false,
        reason: 'empty_after_chunking' as const,
        chunks: 0,
      };
    }
    const indexed = await indexWeaviateSourceDocument(document, chunks, config);
    return {
      indexed,
      reason: indexed ? 'weaviate_indexed' : 'weaviate_embedding_provider_unavailable',
      chunks: indexed ? chunks.length : 0,
      provider: indexed ? 'weaviate' : 'none',
      transferStatus: indexed ? 'complete' : 'pending',
    };
  }

  const weaviateCorpus = false;
  const pineconeGameReady = Boolean(
    (config.jinaKey || config.mistralKey) &&
      config.pineconeHost &&
      config.pineconeKey,
  );
  const weaviateFallbackReady = Boolean(
    (config.jinaKey || config.cohereKey || config.mistralKey) &&
      config.weaviateUrl &&
      config.weaviateKey,
  );

  if (!config.jinaKey && !config.cohereKey && !config.mistralKey) {
    return {
      indexed: false,
      reason: 'embedding_provider_not_configured' as const,
      chunks: 0,
    };
  }

  if (
    document.corpus === 'football_games' &&
    !pineconeGameReady &&
    !weaviateFallbackReady
  ) {
    return {
      indexed: false,
      reason: 'game_vector_providers_not_configured' as const,
      chunks: 0,
      provider: 'none',
      intendedProvider: 'pinecone',
      transferStatus: 'pending',
    };
  }

  if (
    document.corpus !== 'football_games' &&
    !(config.qdrantUrl && config.qdrantKey) &&
    !weaviateFallbackReady
  ) {
    return {
      indexed: false,
      reason: 'qdrant_not_configured' as const,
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

  if (document.corpus === 'football_games' && !pineconeGameReady) {
    const indexed = await indexWeaviateSourceDocument(document, chunks, config);
    return {
      indexed,
      reason: indexed
        ? 'weaviate_fallback_pinecone_unconfigured'
        : 'game_vector_providers_not_configured',
      chunks: indexed ? chunks.length : 0,
      provider: indexed ? 'weaviate' : 'none',
      intendedProvider: 'pinecone',
      transferStatus: 'pending',
    };
  }

  if (
    document.corpus !== 'football_games' &&
    !weaviateCorpus &&
    !(config.qdrantUrl && config.qdrantKey)
  ) {
    const indexed = await indexWeaviateSourceDocument(document, chunks, config);
    return {
      indexed,
      reason: indexed
        ? 'weaviate_fallback_qdrant_unconfigured'
        : 'qdrant_not_configured',
      chunks: indexed ? chunks.length : 0,
      provider: indexed ? 'weaviate' : 'none',
      intendedProvider: 'qdrant',
      transferStatus: 'pending',
    };
  }

  if (
    config.cohereKey &&
    document.corpus !== 'football_games'
  ) {
    if (!(config.qdrantUrl && config.qdrantKey)) {
      return {
        indexed: false,
        reason: 'qdrant_not_configured' as const,
        chunks: 0,
      };
    }

    const vectors: number[][] = [];
    for (let start = 0; start < chunks.length; start += EMBEDDING_BATCH_SIZE) {
      vectors.push(
        ...(await embedCohere(
          chunks.slice(start, start + EMBEDDING_BATCH_SIZE),
          'retrieval.passage',
        )),
      );
    }

    const records = chunks.map((content, chunkIndex) => ({
      id: stableUuid(`${document.documentId}:${chunkIndex}`),
      content,
      chunkIndex,
      vector: vectors[chunkIndex],
    }));

    await requestJson(
      `${config.qdrantUrl}/collections/${QDRANT_COHERE_COLLECTION}/points?wait=true`,
      {
        method: 'PUT',
        headers: {
          'api-key': config.qdrantKey,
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
              embedding_model: COHERE_EMBEDDING_MODEL,
              embedding_dimensions: EMBEDDING_DIMENSIONS,
              collected_at: document.collectedAt,
              historical_reference_date: document.historicalReferenceDate,
              reference_period_start: document.referencePeriodStart,
              reference_period_end: document.referencePeriodEnd,
              verification_status: document.verificationStatus,
              reliability: document.reliability,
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

    if (document.corpus === 'football_language') {
      await requestJson(
        `${config.qdrantUrl}/collections/pes_language_lexical_v1/points?wait=true`,
        {
          method: 'PUT',
          headers: {
            'api-key': config.qdrantKey,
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
                embedding_model: COHERE_EMBEDDING_MODEL,
                embedding_dimensions: EMBEDDING_DIMENSIONS,
                collected_at: document.collectedAt,
                historical_reference_date: document.historicalReferenceDate,
                reference_period_start: document.referencePeriodStart,
                reference_period_end: document.referencePeriodEnd,
                verification_status: document.verificationStatus,
                reliability: document.reliability,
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

    const weaviateIndexed = await indexWeaviateSourceDocument(
      document,
      chunks,
      config,
    );

    return {
      indexed: true,
      reason: 'qdrant_cohere_indexed' as const,
      chunks: chunks.length,
      provider: 'qdrant' as const,
      crossIndexed: weaviateIndexed ? ['weaviate'] : [],
      transferStatus: weaviateIndexed ? 'complete' : 'pending',
    };
  }

  const useMistralForPinecone =
    document.corpus === 'football_games' && Boolean(config.mistralKey);
  const vectors: number[][] = [];
  for (let start = 0; start < chunks.length; start += EMBEDDING_BATCH_SIZE) {
    const batch = chunks.slice(start, start + EMBEDDING_BATCH_SIZE);
    vectors.push(
      ...(useMistralForPinecone
        ? await embedMistral(batch)
        : await embed(batch, 'retrieval.passage')),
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
    embeddingModel: useMistralForPinecone
      ? MISTRAL_EMBEDDING_MODEL
      : EMBEDDING_MODEL,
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
              verification_status: document.verificationStatus,
              reliability: document.reliability,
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

    if (document.corpus === 'football_language') {
      await requestJson(
        `${config.qdrantUrl}/collections/pes_language_lexical_v1/points?wait=true`,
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
                verification_status: document.verificationStatus,
                reliability: document.reliability,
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
  } else {
    await requestJson(`${config.pineconeHost}/vectors/upsert`, {
      method: 'POST',
      headers: {
        'Api-Key': config.pineconeKey as string,
        'X-Pinecone-API-Version': '2025-04',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        namespace: useMistralForPinecone
          ? PINECONE_MISTRAL_NAMESPACE
          : PINECONE_NAMESPACE,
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
            verification_status: document.verificationStatus,
            reliability: document.reliability,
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
  let weaviateIndexed = false;
  try {
    weaviateIndexed = await indexWeaviateSourceDocument(
      document,
      chunks,
      config,
    );
  } catch (error) {
    console.error(
      'Secondary Weaviate cross-index failed after primary indexing.',
      error instanceof Error ? error.message : 'Unknown Weaviate error.',
    );
  }
  const primaryProvider =
    document.corpus === 'football_games' ? 'pinecone' : 'qdrant';

  return {
    indexed: true,
    reason:
      primaryProvider === 'pinecone'
        ? 'pinecone_indexed'
        : 'qdrant_jina_indexed',
    chunks: chunks.length,
    provider: primaryProvider,
    crossIndexed: weaviateIndexed ? ['weaviate'] : [],
    transferStatus: weaviateIndexed ? 'complete' : 'pending',
  };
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
    QDRANT_COHERE_COLLECTION,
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

async function searchCohereVectorCollection(
  queryVector: number[],
  limit: number,
  config: VectorConfig,
): Promise<FootballVectorMatch[]> {
  if (!(config.qdrantUrl && config.qdrantKey)) return [];
  const result = await requestJson<{
    result?: {
      points?: Array<{
        id: string;
        score: number;
        payload?: Record<string, unknown>;
      }>;
    };
  }>(
    `${config.qdrantUrl}/collections/${QDRANT_COHERE_COLLECTION}/points/query`,
    {
      method: 'POST',
      headers: {
        'api-key': config.qdrantKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query: queryVector,
        limit,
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
    },
  );

  return (result.result?.points ?? []).map((point) => ({
    chunk_id: point.id,
    chunk_index: Number(point.payload?.chunk_index ?? 0),
    content: String(point.payload?.text ?? point.payload?.content ?? ''),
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
    source: 'qdrant_cohere' as const,
  }));
}

async function searchMistralVectorCollection(
  queryVector: number[],
  limit: number,
  config: VectorConfig,
): Promise<FootballVectorMatch[]> {
  if (!(config.qdrantUrl && config.qdrantKey)) return [];
  const result = await requestJson<{
    result?: {
      points?: Array<{
        id: string;
        score: number;
        payload?: Record<string, unknown>;
      }>;
    };
  }>(
    `${config.qdrantUrl}/collections/${QDRANT_MISTRAL_COLLECTION}/points/query`,
    {
      method: 'POST',
      headers: {
        'api-key': config.qdrantKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        query: queryVector,
        limit,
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
    },
  );

  return (result.result?.points ?? []).map((point) => ({
    chunk_id: point.id,
    chunk_index: Number(point.payload?.chunk_index ?? 0),
    content: String(point.payload?.text ?? point.payload?.content ?? ''),
    language:
      typeof point.payload?.language === 'string'
        ? point.payload.language
        : null,
    title_path: Array.isArray(point.payload?.title_path)
      ? point.payload.title_path.map(String)
      : typeof point.payload?.source_title === 'string'
        ? [point.payload.source_title]
        : typeof point.payload?.title === 'string'
          ? [point.payload.title]
          : null,
    source_url:
      typeof point.payload?.source_url === 'string'
        ? point.payload.source_url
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
    source: 'qdrant_mistral' as const,
  }));
}

async function searchWeaviateVectorCollection(
  query: string,
  queryVector: number[],
  limit: number,
  config: VectorConfig,
  embeddingModel: string,
): Promise<FootballVectorMatch[]> {
  if (!(config.weaviateUrl && config.weaviateKey)) return [];

  const response = await requestJson<{
    results?: Array<{
      id?: string;
      properties?: {
        chunkId?: string;
        chunkIndex?: number;
        chunkText?: string;
        language?: string;
        sourceTitle?: string;
        sourceUrl?: string;
        reviewStatus?: string;
        embeddingModel?: string;
        sourceTiers?: string[];
        captureCompleteness?: string;
      };
      metadata?: { score?: number; distance?: number; explainScore?: string };
    }>;
  }>(config.weaviateUrl + '/v1/search/' + WEAVIATE_CLASS + '/hybrid', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + config.weaviateKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      query,
      vector: queryVector,
      alpha: 0.55,
      fusionType: 'relativeScore',
      limit,
      where: {
        operator: 'And',
        operands: [
          {
            path: ['recordType'],
            operator: 'Equal',
            valueText: 'source_chunk',
          },
          {
            path: ['reviewStatus'],
            operator: 'Equal',
            valueText: 'approved_for_ingestion',
          },
          {
            path: ['embeddingModel'],
            operator: 'Equal',
            valueText: embeddingModel,
          },
        ],
      },
      queryProperties: ['chunkText'],
      returnProperties: [
        'chunkId',
        'chunkIndex',
        'chunkText',
        'language',
        'sourceTitle',
        'sourceUrl',
        'reviewStatus',
        'sourceTiers',
        'captureCompleteness',
      ],
      returnMetadata: ['score'],
    }),
  });

  return (response.results ?? []).flatMap((item) => {
    const properties = item.properties ?? {};
    const content = properties.chunkText?.trim();
    const chunkId = properties.chunkId ?? item.id;
    if (!content || !chunkId) return [];
    const score = Number(item.metadata?.score ?? 0);
    return [
      {
        chunk_id: chunkId,
        chunk_index: Number(properties.chunkIndex ?? 0),
        content,
        language:
          typeof properties.language === 'string' ? properties.language : null,
        title_path:
          typeof properties.sourceTitle === 'string'
            ? [properties.sourceTitle]
            : null,
        source_url:
          typeof properties.sourceUrl === 'string'
            ? properties.sourceUrl
            : null,
        curation_status:
          typeof properties.reviewStatus === 'string'
            ? properties.reviewStatus
            : null,
        source_tiers: Array.isArray(properties.sourceTiers)
          ? properties.sourceTiers.map(String)
          : null,
        capture_completeness:
          typeof properties.captureCompleteness === 'string'
            ? properties.captureCompleteness
            : null,
        score: Number.isFinite(score) ? score : 0,
        source: 'weaviate' as const,
      },
    ];
  });
}
export async function searchFootballVectors(
  query: string,
  limit = 5,
): Promise<FootballVectorMatch[]> {
  const config = getConfig();
  const safeLimit = Math.min(10, Math.max(1, Math.floor(limit)));
  let mistralQueryVector: number[] | null = null;
  if (config.mistralKey && providerCanBeCalled('mistral')) {
    try {
      [mistralQueryVector] = await embedMistral([query]);
    } catch (error) {
      recordProviderFailure('mistral', error);
      console.error(
        'Mistral vector retrieval failed.',
        error instanceof VectorProviderHttpError
          ? `HTTP ${error.status}`
          : 'network_or_unknown',
      );
    }
  }

  let cohereQueryVector: number[] | null = null;
  if (config.cohereKey && providerCanBeCalled('cohere')) {
    try {
      [cohereQueryVector] = await embedCohere([query], 'retrieval.query');
    } catch (error) {
      recordProviderFailure('cohere', error);
      console.error(
        'Cohere vector retrieval failed.',
        error instanceof VectorProviderHttpError
          ? `HTTP ${error.status}`
          : 'network_or_unknown',
      );
    }
  }

  let cohereMatches: FootballVectorMatch[] = [];
  if (cohereQueryVector && config.qdrantUrl && config.qdrantKey) {
    try {
      cohereMatches = await searchCohereVectorCollection(
        cohereQueryVector,
        safeLimit,
        config,
      );
    } catch (error) {
      console.error(
        'Cohere Qdrant retrieval failed.',
        error instanceof Error ? error.message : 'Unknown Cohere Qdrant error.',
      );
    }
  }

  let queryVector: number[] | null = null;
  if (config.jinaKey && providerCanBeCalled('jina')) {
    try {
      [queryVector] = await embed([query], 'retrieval.query');
    } catch (error) {
      recordProviderFailure('jina', error);
      console.error(
        'Jina vector retrieval failed.',
        error instanceof VectorProviderHttpError
          ? `HTTP ${error.status}`
          : 'network_or_unknown',
      );
    }
  }

  const tasks: Promise<FootballVectorMatch[]>[] = [];

  if (mistralQueryVector && config.pineconeHost && config.pineconeKey) {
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
          vector: mistralQueryVector,
          topK: safeLimit,
          namespace: PINECONE_MISTRAL_NAMESPACE,
          filter: {
            curation_review_status: { $eq: 'approved_for_ingestion' },
          },
          includeMetadata: true,
        }),
      }).then((result) =>
        (result.matches ?? []).map((match) => ({
          chunk_id: match.id,
          chunk_index: Number(match.metadata?.chunk_index ?? 0),
          content: String(match.metadata?.text ?? match.metadata?.content ?? ''),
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

  if (mistralQueryVector && config.qdrantUrl && config.qdrantKey) {
    tasks.push(
      searchMistralVectorCollection(mistralQueryVector, safeLimit, config),
    );
  }

  if (mistralQueryVector && config.weaviateUrl && config.weaviateKey) {
    tasks.push(
      searchWeaviateVectorCollection(
        query,
        mistralQueryVector,
        safeLimit,
        config,
        MISTRAL_EMBEDDING_MODEL,
      ),
    );
  }

  if (cohereQueryVector && config.weaviateUrl && config.weaviateKey) {
    tasks.push(
      searchWeaviateVectorCollection(
        query,
        cohereQueryVector,
        safeLimit,
        config,
        COHERE_EMBEDDING_MODEL,
      ),
    );
  }

  if (
    queryVector &&
    config.weaviateUrl &&
    config.weaviateKey &&
    !cohereQueryVector
  ) {
    tasks.push(
      searchWeaviateVectorCollection(
        query,
        queryVector,
        safeLimit,
        config,
        EMBEDDING_MODEL,
      ),
    );
  }

  if (queryVector && config.qdrantUrl && config.qdrantKey) {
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

  if (queryVector && config.qdrantUrl && config.qdrantKey) {
    tasks.push(
      requestJson<{
        result?: {
          points?: Array<{
            id: string;
            score: number;
            payload?: Record<string, unknown>;
          }>;
        };
      }>(
        `${config.qdrantUrl}/collections/${QDRANT_GAME_KNOWLEDGE_COLLECTION}/points/query`,
        {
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
        },
      ).then((result) =>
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
          source: 'qdrant_game' as const,
        })),
      ),
    );
  }

  if (queryVector && config.pineconeHost && config.pineconeKey) {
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
  const jinaMatches = settled
    .filter(
      (result): result is PromiseFulfilledResult<FootballVectorMatch[]> =>
        result.status === 'fulfilled',
    )
    .flatMap((result) => result.value);

  const unique = new Map<string, FootballVectorMatch>();
  for (const match of [...jinaMatches, ...cohereMatches]) {
    // Preserve the provider identity so matching chunks from different
    // vector stores can each contribute to reciprocal-rank fusion.
    const key = `${match.source}:${match.chunk_id}`;
    const previous = unique.get(key);
    if (!previous || match.score > previous.score) {
      unique.set(key, match);
    }
  }

  // Bound candidates per provider, not globally. This prevents a single
  // provider from crowding out the other providers before RRF.
  const bySource = new Map<
    FootballVectorMatch['source'],
    FootballVectorMatch[]
  >();
  for (const match of unique.values()) {
    const matches = bySource.get(match.source) ?? [];
    matches.push(match);
    bySource.set(match.source, matches);
  }

  console.info('Football vector retrieval summary.', {
    providerCounts: Object.fromEntries(
      [...bySource.entries()].map(([source, matches]) => [
        source,
        matches.length,
      ]),
    ),
    mistralConfigured: Boolean(config.mistralKey),
    qdrantConfigured: Boolean(config.qdrantUrl && config.qdrantKey),
  });

  return [...bySource.values()].flatMap((matches) =>
    matches.sort((left, right) => right.score - left.score).slice(0, safeLimit),
  );
}
