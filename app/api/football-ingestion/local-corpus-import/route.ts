import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';

import { indexFootballDocumentVectors } from '@/lib/ai/football-vector';
import {
  normalizeFootballDocument,
  type NormalizedFootballDocument,
} from '@/lib/ingestion/football-document';
import {
  getPESMongoDb,
  persistFootballDocument,
} from '@/lib/ingestion/mongodb';
import { recordFootballDocumentIngestionAudit } from '@/lib/ingestion/prisma-postgres-audit';
import { createPresignedGetUrl, headBackblazeObject } from '@/lib/storage/backblaze-b2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

function hasValidLocalIngestionSecret(request: Request): boolean {
  const expected = process.env.PES_LOCAL_INGESTION_SECRET ?? '';
  const authorization = request.headers.get('authorization') ?? '';
  const provided = authorization.match(/^Bearer\s+(.+)$/i)?.[1] ?? '';
  if (!expected || !provided) return false;
  const expectedBytes = Buffer.from(expected, 'utf8');
  const providedBytes = Buffer.from(provided, 'utf8');
  return (
    expectedBytes.length === providedBytes.length &&
    timingSafeEqual(expectedBytes, providedBytes)
  );
}

const BATCH_SIZE = 4;

type StagedLocalDocument = {
  sourceUrl: string;
  sourceProvider: string;
  title: string;
  content: string;
  language: string;
  corpus: string;
  sourceKind: string;
  collectedAt: string;
  relatedSources?: string[];
  curation?: Record<string, unknown>;
  rawRecord?: Record<string, unknown>;
};

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter(
        (item): item is string =>
          typeof item === 'string' && item.trim().length > 0,
      )
    : [];
}

function textField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function curated(source: StagedLocalDocument): NonNullable<NormalizedFootballDocument['curation']> {
  const current = source.curation ?? {};
  return {
    reviewStatus:
      current.reviewStatus === 'approved_for_ingestion'
        ? 'approved_for_ingestion'
        : 'pending_review',
    verificationStatus: 'unverified_source_content',
    reliability: 'low',
    sourceParagraphs: [],
    sourceTiers: stringArray(current.sourceTiers).length
      ? stringArray(current.sourceTiers)
      : ['user_supplied_primary_document'],
    captureMethod: textField(current.captureMethod) ?? 'local_file_text_extraction',
    captureCompleteness: textField(current.captureCompleteness) ?? 'text_extraction',
    sourceDocument: textField(current.sourceDocument) ?? textField(source.rawRecord?.localPath),
    curatorialUse: textField(current.curatorialUse) ?? 'User-supplied local football source',
    reviewFlags: [
      ...new Set([
        ...stringArray(current.reviewFlags),
        'automated_local_text_extraction_not_fact_checked',
      ]),
    ],
  };
}

function buildDocument(source: StagedLocalDocument): NormalizedFootballDocument {
  return normalizeFootballDocument({
    sourceUrl: source.sourceUrl,
    sourceProvider: source.sourceProvider || 'manual',
    title: source.title,
    content: source.content,
    language: source.language,
    corpus: source.corpus,
    sourceKind: source.sourceKind,
    collectedAt: source.collectedAt,
    relatedSources: stringArray(source.relatedSources),
    curation: curated(source),
  });
}

export async function GET(request: Request) {
  if (process.env.VERCEL_ENV === 'production') {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }
  if (!process.env.PES_LOCAL_INGESTION_SECRET) {
    return NextResponse.json(
      { error: 'local_ingestion_secret_not_configured' },
      { status: 503 },
    );
  }
  if (!hasValidLocalIngestionSecret(request)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  const params = new URL(request.url).searchParams;
  const objectKey = params.get('objectKey') ?? '';
  const archiveKey = params.get('archiveKey') ?? '';
  const batch = Number(params.get('batch'));
  const dryRun = params.get('dryRun') === '1';

  if (!objectKey.startsWith('pes-cerebro/source-documents/')) {
    return NextResponse.json({ error: 'source_document_object_key_required' }, { status: 400 });
  }
  if (!Number.isInteger(batch) || batch < 1) {
    return NextResponse.json({ error: 'valid_batch_required' }, { status: 400 });
  }

  try {
    const head = await headBackblazeObject(objectKey);
    if (!head) {
      return NextResponse.json({ error: 'source_jsonl_not_found_in_backblaze' }, { status: 404 });
    }
    const response = await fetch(
      createPresignedGetUrl({ objectKey, expiresInSeconds: 900 }),
      { cache: 'no-store' },
    );
    if (!response.ok) {
      return NextResponse.json(
        { error: 'source_jsonl_download_failed', status: response.status },
        { status: 503 },
      );
    }
    const text = await response.text();
    const records = text
      .split(/\r?\n/)
      .filter((line) => line.trim().startsWith('{'))
      .map((line) => JSON.parse(line) as StagedLocalDocument);
    const totalBatches = Math.ceil(records.length / BATCH_SIZE);
    if (batch > Math.max(1, totalBatches)) {
      return NextResponse.json(
        { error: 'batch_out_of_range', expected: totalBatches, records: records.length },
        { status: 400 },
      );
    }

    const selected = records.slice((batch - 1) * BATCH_SIZE, batch * BATCH_SIZE);
    if (dryRun) {
      return NextResponse.json({
        status: 'dry_run',
        objectKey,
        totalRecords: records.length,
        totalBatches,
        batch,
        selected: selected.map((item) => ({
          title: item.title,
          corpus: item.corpus,
          sourceKind: item.sourceKind,
          characters: item.content.length,
          sourceUrl: item.sourceUrl,
        })),
      });
    }

    const db = await getPESMongoDb();
    const collection = db.collection('football_document_ingestion');
    const results = [];
    for (const source of selected) {
      const document = buildDocument(source);
      const persisted = await persistFootballDocument(document);
      let vectorIndex = {
        indexed: false,
        reason: 'indexing_not_attempted' as string | null,
        chunks: 0,
      };
      try {
        vectorIndex = await indexFootballDocumentVectors(document);
      } catch {
        vectorIndex = { indexed: false, reason: 'vector_provider_error', chunks: 0 };
      }
      await collection.updateOne(
        { documentId: persisted.documentId },
        {
          $set: {
            rawRecord: {
              ...(source.rawRecord ?? {}),
              ...(archiveKey ? { backblazeArchiveKey: archiveKey } : {}),
            },
            vectorIndex,
            updatedAt: new Date().toISOString(),
          },
        },
      );
      let audit = { recorded: false, reason: 'audit_not_attempted' as string | null };
      try {
        const auditResult = await recordFootballDocumentIngestionAudit({
          document,
          documentId: persisted.documentId,
          inserted: persisted.inserted,
          duplicate: persisted.duplicate,
          vectorIndex,
        });
        audit = { recorded: auditResult.recorded, reason: auditResult.reason };
      } catch {
        audit = { recorded: false, reason: 'prisma_postgres_error' };
      }
      results.push({
        title: source.title,
        corpus: source.corpus,
        documentId: persisted.documentId,
        inserted: persisted.inserted,
        duplicate: persisted.duplicate,
        vectorIndex,
        auditRecorded: audit.recorded,
        auditReason: audit.reason,
      });
    }

    const indexed = results.filter((item) => item.vectorIndex.indexed).length;
    const audited = results.filter((item) => item.auditRecorded).length;
    return NextResponse.json({
      status: indexed === results.length && audited === results.length ? 'complete' : 'partial',
      objectKey,
      batch,
      totalBatches,
      processed: results.length,
      inserted: results.filter((item) => item.inserted).length,
      duplicates: results.filter((item) => item.duplicate).length,
      indexed,
      audited,
      results,
    });
  } catch (error) {
    return NextResponse.json(
      {
        error: 'local_corpus_import_failed',
        message: error instanceof Error ? error.message.slice(0, 500) : 'unknown',
      },
      { status: 503 },
    );
  }
}
