import { timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const maxDuration = 60;
export const dynamic = 'force-dynamic';

const WEAVIATE_CLASS = 'FootballKnowledgeIndex';
const EMBEDDING_DIMENSIONS = 1024;
const MAX_BATCH_SIZE = 50;
const ALLOWED_EMBEDDING_MODELS = new Set([
  'mistral-embed',
  'embed-multilingual-v3.0',
  'jina-embeddings-v3',
]);

type VectorObject = {
  id: string;
  properties: Record<string, unknown>;
  vector: number[];
};

function safeEqual(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );
}

function validateObject(value: unknown): value is VectorObject {
  if (!value || typeof value !== 'object') return false;
  const object = value as Partial<VectorObject>;
  if (typeof object.id !== 'string' || !isUuid(object.id)) return false;
  if (!object.properties || typeof object.properties !== 'object') return false;
  if (!Array.isArray(object.vector) || object.vector.length !== EMBEDDING_DIMENSIONS) {
    return false;
  }
  if (!object.vector.every((item) => typeof item === 'number' && Number.isFinite(item))) {
    return false;
  }

  const properties = object.properties as Record<string, unknown>;
  if (properties.recordType !== 'source_chunk') return false;
  if (properties.reviewStatus !== 'approved_for_ingestion') return false;
  if (
    typeof properties.embeddingModel !== 'string' ||
    !ALLOWED_EMBEDDING_MODELS.has(properties.embeddingModel)
  ) {
    return false;
  }
  if (typeof properties.chunkText !== 'string') return false;
  if (properties.chunkText.length < 40 || properties.chunkText.length > 1500) {
    return false;
  }
  if (typeof properties.documentId !== 'string' || !properties.documentId) {
    return false;
  }
  if (properties.chunkId !== object.id) return false;
  if (!Number.isInteger(properties.chunkIndex)) return false;
  if (typeof properties.sourceTitle !== 'string' || !properties.sourceTitle) {
    return false;
  }
  if (typeof properties.sourceUrl !== 'string') return false;
  try {
    const url = new URL(properties.sourceUrl);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false;
  } catch {
    return false;
  }
  return true;
}

async function ensureEmbeddingModelProperty(
  baseUrl: string,
  headers: Record<string, string>,
) {
  const schemaResponse = await fetch(
    baseUrl + '/v1/schema/' + WEAVIATE_CLASS,
    {
      headers,
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (!schemaResponse.ok) {
    throw new Error(
      'Weaviate schema check failed (' + schemaResponse.status + ').',
    );
  }

  const schema = (await schemaResponse.json()) as {
    properties?: Array<{ name?: string }>;
  };
  if (schema.properties?.some((property) => property.name === 'embeddingModel')) {
    return false;
  }

  const addResponse = await fetch(
    baseUrl + '/v1/schema/' + WEAVIATE_CLASS + '/properties',
    {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'embeddingModel',
        dataType: ['text'],
      }),
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (!addResponse.ok) {
    const detail = (await addResponse.text()).slice(0, 300);
    if (!/already exists|duplicate/i.test(detail)) {
      throw new Error(
        'Weaviate embeddingModel schema update failed (' +
          addResponse.status +
          '): ' +
          detail,
      );
    }
  }
  return true;
}

async function upsertObject(
  baseUrl: string,
  headers: Record<string, string>,
  object: VectorObject,
) {
  const body = JSON.stringify({
    class: WEAVIATE_CLASS,
    id: object.id,
    properties: object.properties,
    vector: object.vector,
  });
  const url =
    baseUrl + '/v1/objects/' + WEAVIATE_CLASS + '/' + object.id;
  let response = await fetch(url, {
    method: 'PUT',
    headers,
    body,
    cache: 'no-store',
    signal: AbortSignal.timeout(25_000),
  });

  if (response.status === 404) {
    response = await fetch(baseUrl + '/v1/objects', {
      method: 'POST',
      headers,
      body,
      cache: 'no-store',
      signal: AbortSignal.timeout(25_000),
    });
  }

  if (!response.ok) {
    const detail = (await response.text()).slice(0, 350);
    throw new Error('Weaviate write failed (' + response.status + '): ' + detail);
  }
}

export async function POST(request: NextRequest) {
  const expectedSecret = process.env.PES_LOCAL_INGESTION_SECRET ?? '';
  const authorization = request.headers.get('authorization') ?? '';
  const suppliedSecret = authorization.replace(/^Bearer\s+/i, '');

  if (!expectedSecret) {
    return NextResponse.json(
      { ok: false, error: 'Local ingestion authentication is not configured.' },
      { status: 503 },
    );
  }
  if (!suppliedSecret || !safeEqual(suppliedSecret, expectedSecret)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized.' }, { status: 401 });
  }

  const baseUrl = (process.env.WEAVIATE_URL ?? '').replace(/\/+$/, '');
  const apiKey = process.env.WEAVIATE_API_KEY ?? '';
  if (!baseUrl || !apiKey) {
    return NextResponse.json(
      { ok: false, error: 'Weaviate is not configured.' },
      { status: 503 },
    );
  }

  let body: { objects?: unknown[] };
  try {
    body = (await request.json()) as { objects?: unknown[] };
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid JSON body.' }, { status: 400 });
  }

  const objects = body.objects ?? [];
  if (
    !Array.isArray(objects) ||
    objects.length < 1 ||
    objects.length > MAX_BATCH_SIZE
  ) {
    return NextResponse.json(
      { ok: false, error: 'Batch must contain between 1 and 50 objects.' },
      { status: 400 },
    );
  }
  if (!objects.every(validateObject)) {
    return NextResponse.json(
      { ok: false, error: 'One or more vector objects failed schema validation.' },
      { status: 400 },
    );
  }

  const headers = {
    Authorization: 'Bearer ' + apiKey,
    'Content-Type': 'application/json',
  };

  try {
    const schemaChanged = await ensureEmbeddingModelProperty(baseUrl, headers);
    const results: Array<{ id: string; ok: boolean; error?: string }> = [];
    for (let start = 0; start < objects.length; start += 8) {
      const slice = objects.slice(start, start + 8) as VectorObject[];
      const settled = await Promise.allSettled(
        slice.map((object) => upsertObject(baseUrl, headers, object)),
      );
      settled.forEach((result, index) => {
        const object = slice[index];
        if (result.status === 'fulfilled') {
          results.push({ id: object.id, ok: true });
        } else {
          results.push({
            id: object.id,
            ok: false,
            error:
              result.reason instanceof Error
                ? result.reason.message.slice(0, 350)
                : 'Unknown Weaviate error.',
          });
        }
      });
    }

    const written = results.filter((result) => result.ok).length;
    return NextResponse.json({
      ok: written === objects.length,
      requested: objects.length,
      written,
      failed: objects.length - written,
      schemaPropertyAdded: schemaChanged,
      errors: results.filter((result) => !result.ok),
    });
  } catch (error) {
    return NextResponse.json(
      {
        ok: false,
        error:
          error instanceof Error
            ? error.message.slice(0, 500)
            : 'Weaviate batch ingestion failed.',
      },
      { status: 502 },
    );
  }
}
