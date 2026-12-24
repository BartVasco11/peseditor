import { Client, Receiver } from '@upstash/qstash';
import { createHash } from 'node:crypto';
import {
  indexFootballDocumentMistralWeaviateOnly,
  indexFootballDocumentVectors,
  searchFootballVectors,
} from '@/lib/ai/football-vector';
import { normalizeFootballDocument } from '@/lib/ingestion/football-document';
import { getPESMongoDb } from '@/lib/ingestion/mongodb';
import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

type QStashSmokeMessage = {
  event?: string;
  requestId?: string;
  runId?: string;
  query?: string;
  uploadUrl?: string;
  downloadUrl?: string;
  content?: string;
  expectedContent?: string;
};

export async function POST(request: Request) {
  const currentSigningKey = process.env.QSTASH_CURRENT_SIGNING_KEY;
  const nextSigningKey = process.env.QSTASH_NEXT_SIGNING_KEY;
  if (!currentSigningKey || !nextSigningKey) {
    return NextResponse.json(
      { error: 'qstash_signing_keys_not_configured' },
      { status: 503 },
    );
  }

  const signature = request.headers.get('upstash-signature');
  if (!signature)
    return NextResponse.json(
      { error: 'missing_qstash_signature' },
      { status: 401 },
    );

  const body = await request.text();
  const receiver = new Receiver({ currentSigningKey, nextSigningKey });
  try {
    const valid = await receiver.verify({ signature, body, url: request.url });
    if (!valid)
      return NextResponse.json(
        { error: 'invalid_qstash_signature' },
        { status: 401 },
      );
  } catch {
    return NextResponse.json(
      { error: 'invalid_qstash_signature' },
      { status: 401 },
    );
  }

  let message: QStashSmokeMessage;
  try {
    message = JSON.parse(body) as QStashSmokeMessage;
  } catch {
    return NextResponse.json({ error: 'invalid_json' }, { status: 400 });
  }

  if (message.event === 'weaviate-collection-audit') {
    const weaviateUrl = (process.env.WEAVIATE_URL ?? '').replace(/\/+$/, '');
    const weaviateKey = process.env.WEAVIATE_API_KEY;
    if (!weaviateUrl || !weaviateKey) {
      return NextResponse.json(
        { status: 'failed', error: 'weaviate_configuration_missing' },
        { status: 503 },
      );
    }
    const objects: Array<{
      id?: string;
      properties?: Record<string, unknown>;
    }> = [];
    let after: string | undefined;
    let pagesFetched = 0;
    for (let page = 0; page < 100; page += 1) {
      const pageUrl = new URL(weaviateUrl + '/v1/objects');
      pageUrl.searchParams.set('class', 'FootballKnowledgeIndex');
      pageUrl.searchParams.set('limit', '1000');
      if (after) pageUrl.searchParams.set('after', after);
      const response = await fetch(pageUrl.toString(), {
        headers: { Authorization: 'Bearer ' + weaviateKey },
        cache: 'no-store',
      });
      if (!response.ok) {
        return NextResponse.json(
          {
            status: 'failed',
            error: 'weaviate_collection_read_failed',
            httpStatus: response.status,
            page,
          },
          { status: 503 },
        );
      }
      const payload = (await response.json()) as {
        totalResults?: number;
        objects?: Array<{
          id?: string;
          properties?: Record<string, unknown>;
        }>;
      };
      const pageObjects = payload.objects ?? [];
      objects.push(...pageObjects);
      pagesFetched += 1;
      const lastId = pageObjects[pageObjects.length - 1]?.id;
      if (!lastId || lastId === after || pageObjects.length < 1000) {
        break;
      }
      after = lastId;
    }
    const modelCounts: Record<string, number> = {};
    const corpusCounts: Record<string, number> = {};
    const weaviatePlayerStaffIds = new Set<string>();
    for (const object of objects) {
      const properties = object.properties ?? {};
      const model =
        typeof properties.embeddingModel === 'string'
          ? properties.embeddingModel
          : 'legacy_or_missing';
      const corpus =
        typeof properties.corpus === 'string'
          ? properties.corpus
          : 'unknown';
      modelCounts[model] = (modelCounts[model] ?? 0) + 1;
      corpusCounts[corpus] = (corpusCounts[corpus] ?? 0) + 1;
      if (
        (corpus === 'football_players' || corpus === 'football_staff') &&
        typeof properties.documentId === 'string'
      ) {
        weaviatePlayerStaffIds.add(properties.documentId);
      }
    }

    const db = await getPESMongoDb();
    const sourceDocs = await db
      .collection('football_document_ingestion')
      .find({
        'curation.reviewStatus': 'approved_for_ingestion',
        corpus: { $in: ['football_players', 'football_staff'] },
      })
      .project({ documentId: 1, title: 1, corpus: 1, vectorIndex: 1 })
      .toArray();
    const missingByReason: Record<string, number> = {};
    const missingSample: Array<{
      documentId: string;
      title: string;
      corpus: string;
      vectorIndexReason: string;
    }> = [];
    let presentDocuments = 0;
    for (const source of sourceDocs) {
      const documentId =
        typeof source.documentId === 'string' ? source.documentId : '';
      if (documentId && weaviatePlayerStaffIds.has(documentId)) {
        presentDocuments += 1;
        continue;
      }
      const reason =
        typeof source.vectorIndex?.reason === 'string'
          ? source.vectorIndex.reason
          : 'no_vector_index_status';
      missingByReason[reason] = (missingByReason[reason] ?? 0) + 1;
      if (missingSample.length < 12) {
        missingSample.push({
          documentId,
          title: typeof source.title === 'string' ? source.title : '',
          corpus: typeof source.corpus === 'string' ? source.corpus : '',
          vectorIndexReason: reason,
        });
      }
    }
    const summary = {
      status: 'completed',
      weaviateTotalObjects: objects.length,
      objectsFetched: objects.length,
      uniqueWeaviateDocuments: new Set(
        objects
          .map((object) => object.properties?.documentId)
          .filter((value): value is string => typeof value === 'string'),
      ).size,
      weaviatePlayerStaffDocuments: weaviatePlayerStaffIds.size,
      approvedPlayerStaffDocuments: sourceDocs.length,
      presentDocuments,
      missingDocuments: sourceDocs.length - presentDocuments,
      modelCounts,
      corpusCounts,
      missingByReason,
      missingSample,
      pagesFetched,
      truncated: pagesFetched === 100 && objects.length === 100000,
    };
    await db.collection('weaviate_index_audits').insertOne({
      auditRunId: message.requestId ?? 'weaviate-collection-audit',
      createdAt: new Date().toISOString(),
      ...summary,
    });
    console.log('Weaviate collection coverage audit', summary);
    return NextResponse.json(summary);
  }

  if (message.event === 'weaviate-mistral-backfill-batch') {
    const runId = (message.runId ?? message.requestId ?? 'weaviate-mistral-backfill')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 100);
    const qstashToken = process.env.QSTASH_TOKEN;
    if (!qstashToken) {
      return NextResponse.json(
        { status: 'failed', error: 'qstash_token_not_configured', runId },
        { status: 503 },
      );
    }

    const db = await getPESMongoDb();
    const collection = db.collection('football_document_ingestion');
    const baseFilter = {
      'curation.reviewStatus': 'approved_for_ingestion',
      corpus: { $in: ['football_players', 'football_staff'] },
    };
    const inProgressFilter = {
      ...baseFilter,
      'vectorIndex.reason': 'weaviate_mistral_backfill_in_progress',
    };
    const pendingFilter = {
      ...baseFilter,
      'vectorIndex.reason': {
        $nin: [
          'weaviate_mistral_backfill',
          'weaviate_backfill_validation_failed',
        ],
      },
    };
    const source =
      (await collection.findOne(inProgressFilter, { sort: { _id: 1 } })) ??
      (await collection.findOne(pendingFilter, { sort: { _id: 1 } }));

    if (!source) {
      const remaining = await collection.countDocuments(pendingFilter);
      const failed = await collection.countDocuments({
        'vectorIndex.backfillRunId': runId,
        'vectorIndex.reason': 'weaviate_backfill_validation_failed',
      });
      return NextResponse.json({
        status: remaining === 0 ? 'completed' : 'waiting',
        runId,
        remaining,
        validationFailures: failed,
      });
    }

    const sourceRecord = source as Record<string, unknown>;
    const documentId =
      typeof sourceRecord.documentId === 'string'
        ? sourceRecord.documentId
        : '';
    const document =
      source as unknown as Parameters<
        typeof indexFootballDocumentMistralWeaviateOnly
      >[0];
    const existingVectorIndex = (sourceRecord.vectorIndex ?? {}) as Record<
      string,
      unknown
    >;
    const content =
      typeof sourceRecord.content === 'string' ? sourceRecord.content : '';
    if (!documentId || content.trim().length < 40) {
      await collection.updateOne(
        { _id: source._id },
        {
          $set: {
            'vectorIndex.indexed': false,
            'vectorIndex.reason': 'weaviate_backfill_validation_failed',
            'vectorIndex.backfillRunId': runId,
            'vectorIndex.backfillError': 'missing_document_id_or_usable_content',
            updatedAt: new Date().toISOString(),
          },
        },
      );
      const nextUrl = new URL('/api/qstash/football-ingestion', request.url);
      const bypassSecret =
        process.env.PES_VERCEL_BYPASS_SECRET ??
        process.env.VERCEL_AUTOMATION_BYPASS_SECRET ??
        new URL(request.url).searchParams.get('x-vercel-protection-bypass');
      if (bypassSecret) {
        nextUrl.searchParams.set('x-vercel-protection-bypass', bypassSecret);
      }
      await new Client({ token: qstashToken, baseUrl: 'https://qstash-us-east-1.upstash.io' }).publishJSON({
        url: nextUrl.toString(),
        body: { event: 'weaviate-mistral-backfill-batch', runId },
        retries: 3,
      });
      return NextResponse.json({
        status: 'skipped_invalid_document',
        runId,
        documentId: documentId || null,
        nextScheduled: true,
      });
    }

    const startChunk =
      typeof existingVectorIndex.mistralBackfillNextChunk === 'number'
        ? existingVectorIndex.mistralBackfillNextChunk
        : 0;
    let indexed: Awaited<
      ReturnType<typeof indexFootballDocumentMistralWeaviateOnly>
    >;
    try {
      indexed = await indexFootballDocumentMistralWeaviateOnly(document, {
        startChunk,
        maxChunks: 64,
      });
    } catch (error) {
      const providerError = error as {
        status?: unknown;
        retryAfterMs?: unknown;
        message?: unknown;
      };
      if (providerError.status === 429) {
        const retryAfterMs =
          typeof providerError.retryAfterMs === 'number' &&
          providerError.retryAfterMs > 0
            ? providerError.retryAfterMs
            : 300000;
        const delaySeconds = Math.max(300, Math.ceil(retryAfterMs / 1000));
        const retryAt = new Date(Date.now() + delaySeconds * 1000).toISOString();
        await collection.updateOne(
          { _id: source._id },
          {
            $set: {
              'vectorIndex.mistralBackfillStatus': 'rate_limited',
              'vectorIndex.mistralBackfillRetryAt': retryAt,
              'vectorIndex.backfillError': 'mistral_rate_limited',
              updatedAt: new Date().toISOString(),
            },
          },
        );
        const retryUrl = new URL('/api/qstash/football-ingestion', request.url);
        const bypassSecret =
          process.env.PES_VERCEL_BYPASS_SECRET ??
          process.env.VERCEL_AUTOMATION_BYPASS_SECRET ??
          new URL(request.url).searchParams.get('x-vercel-protection-bypass');
        if (bypassSecret) {
          retryUrl.searchParams.set('x-vercel-protection-bypass', bypassSecret);
        }
        await new Client({
          token: qstashToken,
          baseUrl: 'https://qstash-us-east-1.upstash.io',
        }).publishJSON({
          url: retryUrl.toString(),
          body: { event: 'weaviate-mistral-backfill-batch', runId },
          delay: delaySeconds,
          retries: 3,
        });
        console.warn('Mistral backfill paused after provider rate limit.', {
          runId,
          documentId,
          startChunk,
          retryAt,
          delaySeconds,
        });
        return NextResponse.json({
          status: 'rate_limited',
          runId,
          documentId,
          startChunk,
          retryAt,
          retryInSeconds: delaySeconds,
          nextScheduled: true,
        });
      }
      console.error('Mistral Weaviate backfill failed.', {
        runId,
        documentId,
        startChunk,
        error: providerError.message ?? 'mistral_backfill_error',
      });
      return NextResponse.json(
        {
          status: 'failed',
          runId,
          documentId,
          reason: providerError.message ?? 'mistral_backfill_error',
        },
        { status: 503 },
      );
    }
    if (!indexed.indexed || indexed.embeddingModel !== 'mistral-embed') {
      return NextResponse.json(
        {
          status: 'failed',
          runId,
          documentId,
          reason: indexed.reason ?? 'mistral_embedding_not_confirmed',
        },
        { status: 503 },
      );
    }

    const now = new Date().toISOString();
    const complete = indexed.complete === true;
    await collection.updateOne(
      { _id: source._id },
      {
        $set: {
          'vectorIndex.indexed': complete,
          'vectorIndex.reason': complete
            ? 'weaviate_mistral_backfill'
            : 'weaviate_mistral_backfill_in_progress',
          'vectorIndex.chunks': indexed.totalChunks ?? indexed.nextChunk ?? 0,
          'vectorIndex.provider': 'weaviate',
          'vectorIndex.targetStore': 'weaviate',
          'vectorIndex.embeddingModel': indexed.embeddingModel,
          'vectorIndex.mistralIndexed': complete,
          'vectorIndex.mistralChunks': indexed.totalChunks ?? indexed.nextChunk ?? 0,
          'vectorIndex.mistralChunksIndexed': indexed.nextChunk ?? 0,
          'vectorIndex.mistralChunksTotal': indexed.totalChunks ?? 0,
          'vectorIndex.mistralBackfillNextChunk': indexed.nextChunk ?? 0,
          'vectorIndex.mistralBackfillStatus': complete
            ? 'completed'
            : 'in_progress',
          'vectorIndex.mistralBackfillRetryAt': null,
          'vectorIndex.backfillError': null,
          'vectorIndex.mistralCollection': 'FootballKnowledgeIndex',
          'vectorIndex.mistralEmbeddingModel': indexed.embeddingModel,
          'vectorIndex.mistralIndexedAt': complete ? now : null,
          'vectorIndex.transferStatus': complete ? 'complete' : 'pending',
          'vectorIndex.backfillRunId': runId,
          'vectorIndex.backfilledAt': complete ? now : null,
          updatedAt: now,
        },
      },
    );

    const remaining = await collection.countDocuments(pendingFilter);
    const nextUrl = new URL('/api/qstash/football-ingestion', request.url);
    const bypassSecret =
      process.env.PES_VERCEL_BYPASS_SECRET ??
      process.env.VERCEL_AUTOMATION_BYPASS_SECRET ??
      new URL(request.url).searchParams.get('x-vercel-protection-bypass');
    if (bypassSecret) {
      nextUrl.searchParams.set('x-vercel-protection-bypass', bypassSecret);
    }
    if (remaining > 0) {
      await new Client({ token: qstashToken, baseUrl: 'https://qstash-us-east-1.upstash.io' }).publishJSON({
        url: nextUrl.toString(),
        body: { event: 'weaviate-mistral-backfill-batch', runId },
        delay: 5,
        retries: 3,
      });
    }

    return NextResponse.json({
      status: complete ? 'document_completed' : 'document_chunk_batch_indexed',
      runId,
      documentId,
      corpus: sourceRecord.corpus,
      chunksProcessed: indexed.chunks,
      totalChunks: indexed.totalChunks,
      nextChunk: indexed.nextChunk,
      embeddingModel: indexed.embeddingModel,
      remaining,
      nextScheduled: remaining > 0,
    });
  }

  if (message.event === 'backblaze-crud-smoke') {
    const localSecret = process.env.PES_LOCAL_INGESTION_SECRET;
    if (!localSecret)
      return NextResponse.json(
        { error: 'backblaze_smoke_secret_not_configured' },
        { status: 503 },
      );
    const smokeUrl = new URL(
      '/api/football-ingestion/backblaze-smoke?run=1',
      request.url,
    );
    const bypassSecret =
      process.env.VERCEL_AUTOMATION_BYPASS_SECRET ??
      new URL(request.url).searchParams.get('x-vercel-protection-bypass');
    const smoke = await fetch(smokeUrl, {
      headers: {
        Authorization: 'Bearer ' + localSecret,
        ...(bypassSecret ? { 'x-vercel-protection-bypass': bypassSecret } : {}),
      },
      cache: 'no-store',
    });
    const result = await smoke
      .json()
      .catch(() => ({ error: 'invalid_backblaze_smoke_response' }));
    return NextResponse.json(
      {
        status: smoke.ok ? 'backblaze_smoke_passed' : 'backblaze_smoke_failed',
        result,
      },
      { status: smoke.ok ? 200 : 503 },
    );
  }

  if (message.event === 'pinecone-crud-smoke') {
    const requestId = (message.requestId ?? 'pes-pinecone-smoke')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 80);
    const content =
      'PES CRUD temporary Pinecone integration verification. Request ' +
      requestId +
      '. This synthetic record validates the application embedding, Pinecone upsert, vector query, and cleanup pipeline. It is not a football fact and must not be retained as corpus content.';
    const document = normalizeFootballDocument({
      sourceUrl:
        'https://peseditor.vercel.app/integration-smoke/pinecone/' + requestId,
      sourceProvider: 'manual',
      title: 'Temporary PES CRUD Pinecone integration test ' + requestId,
      content,
      language: 'en',
      corpus: 'football_games',
      sourceKind: 'pes_crud_pinecone_smoke_test',
      collectedAt: new Date().toISOString(),
      curation: {
        reviewStatus: 'approved_for_ingestion',
        reliability: 'low',
        sourceTiers: ['synthetic_test'],
        sourceParagraphs: [],
        reviewFlags: [],
        captureMethod: 'automated_integration_smoke_test',
        curatorialUse:
          'Temporary provider verification only; delete immediately after query.',
      },
    });
    const stableId = (value: string) => {
      const hex = createHash('sha256')
        .update(value)
        .digest('hex')
        .slice(0, 32)
        .split('');
      hex[12] = '5';
      hex[16] = ((Number.parseInt(hex[16], 16) & 3) | 8).toString(16);
      const raw = hex.join('');
      return (
        raw.slice(0, 8) +
        '-' +
        raw.slice(8, 12) +
        '-' +
        raw.slice(12, 16) +
        '-' +
        raw.slice(16, 20) +
        '-' +
        raw.slice(20)
      );
    };
    const pineconeHost = (process.env.PINECONE_PES_DT04_HOST ?? '')
      .replace(/\/+$/, '')
      .replace(/^([^h])/, 'https://$1');
    const pineconeKey = process.env.PINECONE_API_KEY;
    const weaviateUrl = (process.env.WEAVIATE_URL ?? '').replace(/\/+$/, '');
    const weaviateKey = process.env.WEAVIATE_API_KEY;
    const ids = Array.from(
      { length: 1 },
      (_, index) => document.documentId + ':' + index,
    );
    let indexed: Awaited<
      ReturnType<typeof indexFootballDocumentVectors>
    > | null = null;
    let queryResults: Awaited<ReturnType<typeof searchFootballVectors>> = [];
    let operationError: string | null = null;
    let pineconeDeleteStatus: number | null = null;
    let pineconeFetchStatus: number | null = null;
    let pineconeAbsentAfterDelete = false;
    let weaviateDeleteStatus: number | null = null;
    let weaviateAbsentAfterDelete = false;
    try {
      indexed = await indexFootballDocumentVectors(document);
      if (!indexed.indexed || indexed.provider !== 'pinecone')
        throw new Error('pinecone_ingestion_not_confirmed:' + indexed.reason);
      queryResults = await searchFootballVectors(content, 5);
      if (
        !queryResults.some(
          (item) => item.source === 'pinecone' && ids.includes(item.chunk_id),
        )
      )
        throw new Error('pinecone_query_did_not_return_smoke_record');
    } catch (error) {
      operationError =
        error instanceof Error
          ? error.message.slice(0, 300)
          : 'pinecone_smoke_failed';
    } finally {
      if (pineconeHost && pineconeKey) {
        try {
          const deleted = await fetch(pineconeHost + '/vectors/delete', {
            method: 'POST',
            headers: {
              'Api-Key': pineconeKey,
              'X-Pinecone-API-Version': '2025-04',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ ids, namespace: 'game-knowledge-mistral-v1' }),
            cache: 'no-store',
          });
          pineconeDeleteStatus = deleted.status;
          const fetched = await fetch(
            pineconeHost +
              '/vectors/fetch?ids=' +
              encodeURIComponent(ids[0]) +
              '&namespace=' +
              encodeURIComponent('game-knowledge-mistral-v1'),
            {
              headers: {
                'Api-Key': pineconeKey,
                'X-Pinecone-API-Version': '2025-04',
              },
              cache: 'no-store',
            },
          );
          pineconeFetchStatus = fetched.status;
          const payload = (await fetched.json().catch(() => ({}))) as {
            vectors?: Record<string, unknown>;
          };
          pineconeAbsentAfterDelete = fetched.ok && !payload.vectors?.[ids[0]];
          if (!deleted.ok || !fetched.ok || !pineconeAbsentAfterDelete) {
            operationError ??= 'pinecone_cleanup_verification_failed';
          }
        } catch {
          operationError ??= 'pinecone_cleanup_request_failed';
        }
      }
      if (weaviateUrl && weaviateKey) {
        try {
          const id = stableId(document.documentId + ':0');
          const base =
            weaviateUrl + '/v1/objects/' + 'FootballKnowledgeIndex' + '/' + id;
          const deleted = await fetch(base, {
            method: 'DELETE',
            headers: { Authorization: 'Bearer ' + weaviateKey },
            cache: 'no-store',
          });
          weaviateDeleteStatus = deleted.status;
          const checked = await fetch(base, {
            headers: { Authorization: 'Bearer ' + weaviateKey },
            cache: 'no-store',
          });
          weaviateAbsentAfterDelete = checked.status === 404;
          if (!deleted.ok || !weaviateAbsentAfterDelete) {
            operationError ??= 'weaviate_cleanup_verification_failed';
          }
        } catch {
          operationError ??= 'weaviate_cleanup_request_failed';
        }
      }
    }
    return NextResponse.json(
      {
        status: operationError ? 'failed' : 'passed',
        ingestion: indexed
          ? {
              indexed: indexed.indexed,
              provider: indexed.provider,
              reason: indexed.reason,
              chunks: indexed.chunks,
              crossIndexed: indexed.crossIndexed ?? [],
            }
          : null,
        query: {
          totalMatches: queryResults.length,
          pineconeMatches: queryResults.filter(
            (item) => item.source === 'pinecone' && ids.includes(item.chunk_id),
          ).length,
        },
        cleanup: {
          pineconeDeleteStatus,
          pineconeFetchStatus,
          pineconeAbsentAfterDelete,
          weaviateDeleteStatus,
          weaviateAbsentAfterDelete,
        },
        error: operationError,
      },
      { status: operationError ? 503 : 200 },
    );
  }
  if (message.event === 'upstash-blob-upload-smoke') {
    const uploadUrl = new URL(message.uploadUrl ?? 'https://invalid.invalid');
    const allowedPath =
      '/7004f427-88cd-41e3-8bc1-102c8a3fe723/smoke-tests/pes-crud/upstash-blob-smoke-20261224.txt';
    if (
      !uploadUrl.hostname.endsWith('.r2.cloudflarestorage.com') ||
      uploadUrl.pathname !== allowedPath
    ) {
      return NextResponse.json({ error: 'invalid_blob_upload_target' }, { status: 400 });
    }
    const content =
      typeof message.content === 'string'
        ? message.content
        : 'PES CRUD Blob smoke test payload for temporary upload and delete';
    const uploaded = await fetch(uploadUrl.toString(), {
      method: 'PUT',
      headers: {
        'content-type': 'text/plain',
        'cache-control': 'private, max-age=3600',
        'content-length': String(Buffer.byteLength(content)),
      },
      body: content,
      cache: 'no-store',
    });
    return NextResponse.json(
      {
        status: uploaded.ok ? 'upstash_blob_uploaded' : 'upstash_blob_upload_failed',
        httpStatus: uploaded.status,
        path: 'smoke-tests/pes-crud/upstash-blob-smoke-20261224.txt',
      },
      { status: uploaded.ok ? 200 : 503 },
    );
  }

  if (message.event === 'upstash-blob-read-smoke') {
    const downloadUrl = new URL(message.downloadUrl ?? 'https://invalid.invalid');
    const allowedPath =
      '/7004f427-88cd-41e3-8bc1-102c8a3fe723/smoke-tests/pes-crud/upstash-blob-smoke-20261224.txt';
    if (
      !downloadUrl.hostname.endsWith('.r2.cloudflarestorage.com') ||
      downloadUrl.pathname !== allowedPath
    ) {
      return NextResponse.json({ error: 'invalid_blob_download_target' }, { status: 400 });
    }
    const expected =
      typeof message.expectedContent === 'string'
        ? message.expectedContent
        : 'PES CRUD Blob smoke test payload for temporary upload and delete';
    const downloaded = await fetch(downloadUrl.toString(), {
      method: 'GET',
      cache: 'no-store',
    });
    const actual = await downloaded.text();
    const matches = downloaded.ok && actual === expected;
    return NextResponse.json(
      {
        status: matches ? 'upstash_blob_read_verified' : 'upstash_blob_read_failed',
        httpStatus: downloaded.status,
        contentMatches: matches,
      },
      { status: matches ? 200 : 503 },
    );
  }

  if (message.event === 'weaviate-batch-mistral-smoke') {
    const localSecret = process.env.PES_LOCAL_INGESTION_SECRET;
    const weaviateUrl = (process.env.WEAVIATE_URL ?? '').replace(/\/+$/, '');
    const weaviateKey = process.env.WEAVIATE_API_KEY;
    if (!localSecret || !weaviateUrl || !weaviateKey) {
      return NextResponse.json(
        { status: 'failed', error: 'weaviate_batch_smoke_configuration_missing' },
        { status: 503 },
      );
    }
    const requestId = (message.requestId ?? 'weaviate-batch-mistral-smoke')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 80);
    const id = (() => {
      const hex = createHash('sha256')
        .update('weaviate-batch-mistral-smoke:' + requestId)
        .digest('hex')
        .slice(0, 32)
        .split('');
      hex[12] = '5';
      hex[16] = ((Number.parseInt(hex[16], 16) & 3) | 8).toString(16);
      const raw = hex.join('');
      return (
        raw.slice(0, 8) +
        '-' +
        raw.slice(8, 12) +
        '-' +
        raw.slice(12, 16) +
        '-' +
        raw.slice(16, 20) +
        '-' +
        raw.slice(20)
      );
    })();
    const content =
      'Synthetic Mistral batch-ingestion validation record for PES CRUD. This object verifies that the Weaviate batch endpoint accepts the mistral-embed model metadata and persists it correctly.';
    const object = {
      id,
      properties: {
        recordType: 'source_chunk',
        recordId: 'source:weaviate-batch-mistral-smoke:' + requestId,
        documentId: 'weaviate-batch-mistral-smoke:' + requestId,
        chunkId: id,
        chunkIndex: 0,
        sourceUrl:
          'https://peseditor.vercel.app/integration-smoke/weaviate-batch-mistral/' +
          requestId,
        sourceTitle: 'Temporary Weaviate Mistral batch test ' + requestId,
        corpus: 'football_players',
        sourceKind: 'pes_crud_weaviate_batch_mistral_smoke_test',
        language: 'en',
        chunkText: content,
        embeddingModel: 'mistral-embed',
        contentHash: createHash('sha256').update(content).digest('hex'),
        sourceTiers: ['synthetic_test'],
        reviewStatus: 'approved_for_ingestion',
        captureCompleteness: 'complete',
        curatorialUse: 'Temporary batch-route validation only.',
        sourceDocument: 'PES CRUD smoke test',
        sourceParagraphs: [],
        collectedAt: new Date().toISOString(),
        verificationStatus: 'unverified_source_content',
        reliability: 'low',
        sourceProvider: 'manual',
        captureMethod: 'automated_integration_smoke_test',
        suggestedRoute: 'Weaviate Mistral batch validation',
        reviewFlags: ['synthetic_test'],
        relatedSources: [],
      },
      vector: Array.from({ length: 1024 }, (_, index) => (index === 0 ? 1 : 0)),
    };
    let batchResult: Record<string, unknown> | null = null;
    let operationError: string | null = null;
    let storedEmbeddingModel: string | null = null;
    let deleteStatus: number | null = null;
    let absentAfterDelete = false;
    try {
      const bypassSecret =
        process.env.VERCEL_AUTOMATION_BYPASS_SECRET ??
        new URL(request.url).searchParams.get('x-vercel-protection-bypass');
      const batchResponse = await fetch(
        new URL('/api/football-ingestion/weaviate-batch', request.url),
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + localSecret,
            'Content-Type': 'application/json',
            ...(bypassSecret
              ? { 'x-vercel-protection-bypass': bypassSecret }
              : {}),
          },
          body: JSON.stringify({ objects: [object] }),
          cache: 'no-store',
        },
      );
      batchResult = (await batchResponse.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      if (!batchResponse.ok || batchResult.ok !== true) {
        throw new Error(
          'weaviate_batch_mistral_write_failed:' + batchResponse.status,
        );
      }
      const objectUrl =
        weaviateUrl + '/v1/objects/FootballKnowledgeIndex/' + id;
      const stored = await fetch(objectUrl, {
        headers: { Authorization: 'Bearer ' + weaviateKey },
        cache: 'no-store',
      });
      if (!stored.ok) {
        throw new Error('weaviate_batch_mistral_read_failed:' + stored.status);
      }
      const payload = (await stored.json()) as {
        properties?: { embeddingModel?: unknown };
      };
      storedEmbeddingModel =
        typeof payload.properties?.embeddingModel === 'string'
          ? payload.properties.embeddingModel
          : null;
      if (storedEmbeddingModel !== 'mistral-embed') {
        throw new Error('weaviate_batch_mistral_metadata_mismatch');
      }
    } catch (error) {
      operationError =
        error instanceof Error
          ? error.message.slice(0, 300)
          : 'weaviate_batch_mistral_smoke_failed';
    } finally {
      try {
        const objectUrl =
          weaviateUrl + '/v1/objects/FootballKnowledgeIndex/' + id;
        const deleted = await fetch(objectUrl, {
          method: 'DELETE',
          headers: { Authorization: 'Bearer ' + weaviateKey },
          cache: 'no-store',
        });
        deleteStatus = deleted.status;
        const checked = await fetch(objectUrl, {
          headers: { Authorization: 'Bearer ' + weaviateKey },
          cache: 'no-store',
        });
        absentAfterDelete = checked.status === 404;
        if (!deleted.ok || !absentAfterDelete) {
          operationError ??= 'weaviate_batch_mistral_cleanup_failed';
        }
      } catch {
        operationError ??= 'weaviate_batch_mistral_cleanup_request_failed';
      }
    }
    if (operationError) {
      console.error('Weaviate Mistral batch smoke failed.', {
        requestId,
        error: operationError,
        batch: batchResult,
        deleteStatus,
        absentAfterDelete,
      });
    }
    return NextResponse.json(
      {
        status: operationError ? 'failed' : 'passed',
        batch: batchResult,
        storedEmbeddingModel,
        cleanup: { deleteStatus, absentAfterDelete },
        error: operationError,
      },
      { status: operationError ? 503 : 200 },
    );
  }

  if (message.event === 'weaviate-mistral-crud-smoke') {
    const requestId = (message.requestId ?? 'pes-weaviate-mistral-smoke')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 80);
    const content =
      'PES CRUD temporary Weaviate Mistral vector verification. Request ' +
      requestId +
      '. Synthetic test record for validating Mistral embedding, Weaviate upsert, hybrid retrieval, and cleanup. This is not a football fact and must not remain in the knowledge corpus.';
    const document = normalizeFootballDocument({
      sourceUrl:
        'https://peseditor.vercel.app/integration-smoke/weaviate/' + requestId,
      sourceProvider: 'manual',
      title: 'Temporary PES CRUD Weaviate Mistral test ' + requestId,
      content,
      language: 'en',
      corpus: 'football_players',
      sourceKind: 'pes_crud_weaviate_mistral_smoke_test',
      collectedAt: new Date().toISOString(),
      curation: {
        reviewStatus: 'approved_for_ingestion',
        reliability: 'low',
        sourceTiers: ['synthetic_test'],
        sourceParagraphs: [],
        reviewFlags: [],
        captureMethod: 'automated_integration_smoke_test',
        curatorialUse:
          'Temporary provider verification only; delete immediately after query.',
      },
    });
    const stableId = (value: string) => {
      const hex = createHash('sha256')
        .update(value)
        .digest('hex')
        .slice(0, 32)
        .split('');
      hex[12] = '5';
      hex[16] = ((Number.parseInt(hex[16], 16) & 3) | 8).toString(16);
      const raw = hex.join('');
      return (
        raw.slice(0, 8) +
        '-' +
        raw.slice(8, 12) +
        '-' +
        raw.slice(12, 16) +
        '-' +
        raw.slice(16, 20) +
        '-' +
        raw.slice(20)
      );
    };
    const weaviateUrl = (process.env.WEAVIATE_URL ?? '').replace(/\/+$/, '');
    const weaviateKey = process.env.WEAVIATE_API_KEY;
    const id = stableId(document.documentId + ':0');
    let indexed: Awaited<ReturnType<typeof indexFootballDocumentVectors>> | null =
      null;
    let queryResults: Awaited<ReturnType<typeof searchFootballVectors>> = [];
    let operationError: string | null = null;
    let deleteStatus: number | null = null;
    let absentAfterDelete = false;
    let storedEmbeddingModel: string | null = null;
    try {
      indexed = await indexFootballDocumentVectors(document);
      if (!indexed.indexed || indexed.provider !== 'weaviate') {
        throw new Error('weaviate_mistral_ingestion_not_confirmed:' + indexed.reason);
      }
      const objectUrl = weaviateUrl + '/v1/objects/FootballKnowledgeIndex/' + id;
      const stored = await fetch(objectUrl, {
        headers: { Authorization: 'Bearer ' + weaviateKey },
        cache: 'no-store',
      });
      if (!stored.ok) {
        throw new Error('weaviate_mistral_object_read_failed:' + stored.status);
      }
      const storedPayload = (await stored.json()) as {
        properties?: { embeddingModel?: unknown };
      };
      storedEmbeddingModel =
        typeof storedPayload.properties?.embeddingModel === 'string'
          ? storedPayload.properties.embeddingModel
          : null;
      if (storedEmbeddingModel !== 'mistral-embed') {
        throw new Error(
          'weaviate_embedding_model_mismatch:' + (storedEmbeddingModel ?? 'missing'),
        );
      }
      queryResults = await searchFootballVectors(content, 5);
      if (
        !queryResults.some(
          (item) => item.source === 'weaviate' && item.chunk_id === id,
        )
      ) {
        throw new Error('weaviate_mistral_query_did_not_return_smoke_record');
      }
    } catch (error) {
      operationError =
        error instanceof Error
          ? error.message.slice(0, 300)
          : 'weaviate_mistral_smoke_failed';
    } finally {
      if (weaviateUrl && weaviateKey) {
        try {
          const objectUrl =
            weaviateUrl + '/v1/objects/FootballKnowledgeIndex/' + id;
          const deleted = await fetch(objectUrl, {
            method: 'DELETE',
            headers: { Authorization: 'Bearer ' + weaviateKey },
            cache: 'no-store',
          });
          deleteStatus = deleted.status;
          const checked = await fetch(objectUrl, {
            headers: { Authorization: 'Bearer ' + weaviateKey },
            cache: 'no-store',
          });
          absentAfterDelete = checked.status === 404;
          if (!deleted.ok || !absentAfterDelete) {
            operationError ??= 'weaviate_mistral_cleanup_verification_failed';
          }
        } catch {
          operationError ??= 'weaviate_mistral_cleanup_request_failed';
        }
      } else {
        operationError ??= 'weaviate_not_configured_for_cleanup';
      }
    }
    return NextResponse.json(
      {
        status: operationError ? 'failed' : 'passed',
        ingestion: indexed
          ? {
              indexed: indexed.indexed,
              provider: indexed.provider,
              reason: indexed.reason,
              chunks: indexed.chunks,
              storedEmbeddingModel,
            }
          : null,
        query: {
          totalMatches: queryResults.length,
          weaviateMatches: queryResults.filter(
            (item) => item.source === 'weaviate' && item.chunk_id === id,
          ).length,
        },
        cleanup: { deleteStatus, absentAfterDelete },
        error: operationError,
      },
      { status: operationError ? 503 : 200 },
    );
  }
  if (message.event === 'weaviate-hybrid-smoke') {
    const query = (
      message.query ?? 'historical football player attributes PES 2013'
    ).slice(0, 200);
    const results = await searchFootballVectors(query, 5);
    const weaviateMatches = results.filter(
      (item) => item.source === 'weaviate',
    ).length;
    return NextResponse.json({
      status: 'weaviate_hybrid_query_completed',
      query,
      totalMatches: results.length,
      weaviateMatches,
      sources: [...new Set(results.map((item) => item.source))],
    });
  }
  if (message.event !== 'pes-crud-qstash-smoke') {
    return NextResponse.json({ error: 'unsupported_event' }, { status: 400 });
  }

  return NextResponse.json({
    status: 'consumed',
    event: message.event,
    requestId: message.requestId ?? null,
    verified: true,
  });
}
