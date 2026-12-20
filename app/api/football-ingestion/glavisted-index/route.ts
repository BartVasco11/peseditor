import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NextResponse } from 'next/server';

import {
  FootballDocumentValidationError,
  normalizeFootballDocument,
} from '@/lib/ingestion/football-document';
import { indexFootballDocumentVectors } from '@/lib/ai/football-vector';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const MAX_DOCUMENTS_PER_REQUEST = 8;
const ALLOWED_CORPORA = new Set([
  'football_language',
  'football_general',
  'football_players',
]);

export async function POST(request: Request) {
  if (process.env.VERCEL_ENV === 'production') {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }

  const secret = process.env.GLAVISTED_INDEX_SECRET;
  if (!secret || request.headers.get('authorization') !== 'Bearer ' + secret) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'invalid_json' }, { status: 400 });
  }

  if (
    !body ||
    typeof body !== 'object' ||
    !Array.isArray((body as { documents?: unknown }).documents)
  ) {
    return NextResponse.json({ error: 'documents_array_required' }, { status: 400 });
  }

  const documents = (body as { documents: unknown[] }).documents;
  if (
    documents.length === 0 ||
    documents.length > MAX_DOCUMENTS_PER_REQUEST
  ) {
    return NextResponse.json(
      { error: 'invalid_batch_size', maximum: MAX_DOCUMENTS_PER_REQUEST },
      { status: 400 },
    );
  }

  const results: Array<{
    documentId: string;
    corpus: string;
    chunks: number;
    reason: string | null;
  }> = [];

  for (const input of documents) {
    if (!input || typeof input !== 'object') {
      return NextResponse.json({ error: 'invalid_document' }, { status: 400 });
    }

    const candidate = input as Record<string, unknown>;
    if (
      candidate.sourceProvider !== 'manual' ||
      typeof candidate.sourceUrl !== 'string' ||
      !candidate.sourceUrl.startsWith('https://glavisted.blogspot.com/') ||
      typeof candidate.sourceKind !== 'string' ||
      !candidate.sourceKind.startsWith('glavisted_') ||
      typeof candidate.corpus !== 'string' ||
      !ALLOWED_CORPORA.has(candidate.corpus)
    ) {
      return NextResponse.json(
        { error: 'document_outside_glavisted_ingestion_scope' },
        { status: 400 },
      );
    }

    try {
      const normalized = normalizeFootballDocument(candidate);
      const result = await indexFootballDocumentVectors(normalized);

      if (!result.indexed) {
        return NextResponse.json(
          {
            error: 'vector_indexing_failed',
            failedDocumentId: normalized.documentId,
            reason: result.reason,
            completed: results,
          },
          { status: 503 },
        );
      }

      results.push({
        documentId: normalized.documentId,
        corpus: normalized.corpus,
        chunks: result.chunks,
        reason: result.reason,
      });
    } catch (error) {
      return NextResponse.json(
        {
          error:
            error instanceof FootballDocumentValidationError
              ? 'document_validation_failed'
              : 'vector_indexing_error',
          message:
            error instanceof Error ? error.message.slice(0, 500) : 'unknown',
          completed: results,
        },
        { status: 400 },
      );
    }
  }

  return NextResponse.json(
    { indexedDocuments: results.length, results },
    {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
    },
  );
}

export async function GET(request: Request) {
  if (process.env.VERCEL_ENV === 'production') {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }

  const searchParams = new URL(request.url).searchParams;
  if (searchParams.get('audit') === '1') {
    const weaviateUrl = process.env.WEAVIATE_URL?.replace(/\/+$/, '');
    const weaviateKey = process.env.WEAVIATE_API_KEY;
    if (!weaviateUrl || !weaviateKey) {
      return NextResponse.json(
        { error: 'weaviate_credentials_not_configured' },
        { status: 503 },
      );
    }

    let weaviateStatus = 200;
    let weaviateError: string | null = null;
    let sourceChunkCount = 0;
    let after: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const objectsUrl = new URL(weaviateUrl + '/v1/objects');
      objectsUrl.searchParams.set('class', 'FootballKnowledgeIndex');
      objectsUrl.searchParams.set('limit', '1000');
      objectsUrl.searchParams.set('include', 'properties');
      if (after) objectsUrl.searchParams.set('after', after);

      const response = await fetch(objectsUrl, {
        headers: { Authorization: 'Bearer ' + weaviateKey },
        cache: 'no-store',
      });
      if (!response.ok) {
        weaviateStatus = response.status;
        weaviateError = (await response.text()).slice(0, 300);
        break;
      }

      const payload = (await response.json()) as {
        objects?: Array<{
          id: string;
          properties?: Record<string, unknown>;
        }>;
      };
      const objects = payload.objects ?? [];
      for (const object of objects) {
        if (
          object.properties?.recordType === 'source_chunk' &&
          typeof object.properties.sourceKind === 'string' &&
          object.properties.sourceKind.startsWith('glavisted_')
        ) {
          sourceChunkCount += 1;
        }
      }

      if (objects.length < 1000) break;
      const nextAfter = objects[objects.length - 1]?.id;
      if (!nextAfter || nextAfter === after) break;
      after = nextAfter;
    }
    const qdrantUrl = process.env.QDRANT_URL?.replace(/\/+$/, '');
    const qdrantKey = process.env.QDRANT_API_KEY;
    const qdrantAudit: Record<string, unknown> = {};
    if (qdrantUrl && qdrantKey) {
      for (const collection of [
        'football_knowledge_cohere_v1',
        'pes_language_lexical_v1',
      ]) {
        const kinds =
          collection === 'pes_language_lexical_v1'
            ? [
                'glavisted_position_code_crosswalk',
                'glavisted_nationality_code_crosswalk',
              ]
            : [
                'glavisted_position_code_crosswalk',
                'glavisted_nationality_code_crosswalk',
                'glavisted_ranking_source_chunk',
              ];
        const counts: Record<string, number | null> = {};
        for (const kind of kinds) {
          const countResponse = await fetch(
            qdrantUrl + '/collections/' + collection + '/points/count',
            {
              method: 'POST',
              headers: {
                'api-key': qdrantKey,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                exact: true,
                filter: {
                  must: [{ key: 'source_kind', match: { value: kind } }],
                },
              }),
              cache: 'no-store',
            },
          );
          const countPayload = (await countResponse.json()) as {
            result?: { count?: number };
          };
          counts[kind] = countResponse.ok
            ? countPayload.result?.count ?? null
            : null;
        }
        qdrantAudit[collection] = counts;
      }
    }

    const rawPineconeHost = process.env.PINECONE_PES_DT04_HOST?.trim();
    const pineconeHost = rawPineconeHost
      ? (rawPineconeHost.startsWith('http') ? rawPineconeHost : 'https://' + rawPineconeHost).replace(/\/+$/, '')
      : undefined;
    const pineconeKey = process.env.PINECONE_API_KEY;
    let pineconeAudit: Record<string, unknown> = {
      configured: Boolean(pineconeHost && pineconeKey),
    };
    if (pineconeHost && pineconeKey) {
      const pineconeResponse = await fetch(
        pineconeHost + '/describe_index_stats',
        {
          method: 'POST',
          headers: {
            'Api-Key': pineconeKey,
            'Content-Type': 'application/json',
          },
          body: '{}',
          cache: 'no-store',
        },
      );
      const pineconePayload = (await pineconeResponse.json()) as {
        totalVectorCount?: number;
        namespaces?: Record<string, { vectorCount?: number }>;
      };
      pineconeAudit = {
        httpStatus: pineconeResponse.status,
        totalVectorCount: pineconePayload.totalVectorCount ?? null,
        namespaces: pineconePayload.namespaces ?? {},
      };
    }

    return NextResponse.json(
      {
        weaviate: {
          host: new URL(weaviateUrl).host,
          httpStatus: weaviateStatus,
          sourceChunkCount,
          error: weaviateError,
        },
        qdrant: qdrantAudit,
        pinecone: pineconeAudit,
      },
      { status: weaviateStatus === 200 ? 200 : 502, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const batchNumber = Number(new URL(request.url).searchParams.get('batch'));
  const totalBatches = 10;
  if (
    !Number.isInteger(batchNumber) ||
    batchNumber < 1 ||
    batchNumber > totalBatches
  ) {
    return NextResponse.json(
      { error: 'batch_must_be_between_1_and_10' },
      { status: 400 },
    );
  }

  const secret = process.env.GLAVISTED_INDEX_SECRET;
  if (!secret) {
    return NextResponse.json(
      { error: 'index_secret_not_configured' },
      { status: 503 },
    );
  }

  const filePath = join(
    process.cwd(),
    'data',
    'ingestion',
    'glavisted_vector_documents_20261220.jsonl',
  );
  const documents = readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  if (documents.length !== 80) {
    return NextResponse.json(
      { error: 'approved_glavisted_batch_file_invalid', count: documents.length },
      { status: 500 },
    );
  }

  const batch = documents.slice(
    (batchNumber - 1) * MAX_DOCUMENTS_PER_REQUEST,
    batchNumber * MAX_DOCUMENTS_PER_REQUEST,
  );
  const internalRequest = new Request(request.url, {
    method: 'POST',
    headers: {
      authorization: 'Bearer ' + secret,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ documents: batch }),
  });
  const response = await POST(internalRequest);
  const payload = await response.json();
  return NextResponse.json(
    { batch: batchNumber, totalBatches, ...payload },
    { status: response.status, headers: { 'Cache-Control': 'no-store' } },
  );
}
