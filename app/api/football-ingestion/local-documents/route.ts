import { timingSafeEqual } from 'node:crypto';
import type { ObjectId } from 'mongodb';
import { NextResponse } from 'next/server';

import { indexFootballDocumentVectors, getFootballVectorReadiness } from '@/lib/ai/football-vector';
import {
  normalizeFootballDocument,
  type NormalizedFootballDocument,
} from '@/lib/ingestion/football-document';
import { getPESMongoDb } from '@/lib/ingestion/mongodb';
import { recordFootballDocumentIngestionAudit } from '@/lib/ingestion/prisma-postgres-audit';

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

const COLLECTION_NAME = 'football_document_ingestion';
const BATCH_SIZE = 4;
const LOCAL_SOURCE_KINDS = [
  'local_pdf',
  'local_docx',
  'local_text',
  'local_spreadsheet',
] as const;

type StoredLocalDocument = {
  _id: ObjectId;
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
  vectorIndex?: { indexed?: boolean; reason?: string | null; chunks?: number };
};

function textField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter(
        (item): item is string =>
          typeof item === 'string' && item.trim().length > 0,
      )
    : [];
}

function approveLocalCuration(
  source: StoredLocalDocument,
): NonNullable<NormalizedFootballDocument['curation']> {
  const current = source.curation ?? {};
  const flags = new Set([
    ...stringArray(current.reviewFlags),
    'automated_local_text_extraction_not_fact_checked',
  ]);
  return {
    reviewStatus: 'approved_for_ingestion',
    verificationStatus: 'unverified_source_content',
    reliability: 'low',
    sourceParagraphs: [],
    sourceTiers: ['user_supplied_primary_document'],
    captureMethod: 'local_file_text_extraction',
    captureCompleteness:
      textField(current.captureCompleteness) ?? 'text_extraction',
    sourceDocument:
      textField(current.sourceDocument) ??
      textField(source.rawRecord?.localPath),
    curatorialUse:
      textField(current.curatorialUse) ??
      'Local football document routed to ' + source.corpus,
    reviewFlags: [...flags],
  };
}

function buildLocalDocument(
  source: StoredLocalDocument,
): NormalizedFootballDocument {
  return normalizeFootballDocument({
    sourceUrl: source.sourceUrl,
    sourceProvider: 'manual',
    title: source.title,
    content: source.content,
    language: source.language,
    corpus: source.corpus,
    sourceKind: source.sourceKind,
    collectedAt: source.collectedAt,
    relatedSources: stringArray(source.relatedSources),
    curation: approveLocalCuration(source),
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

  try {
    const db = await getPESMongoDb();
    const collection = db.collection<StoredLocalDocument>(COLLECTION_NAME);
    const allSources = await collection
      .find({
        sourceKind: { $in: [...LOCAL_SOURCE_KINDS] },
        content: { $type: 'string' },
      })
      .sort({ sourceUrl: 1 })
      .toArray();
    const eligible = allSources.filter(
      (source) =>
        source.content.trim().length >= 50 &&
        source.curation?.captureCompleteness !== 'ocr_required',
    );
    const pending = eligible.filter(
      (source) => source.vectorIndex?.indexed !== true,
    );
    const params = new URL(request.url).searchParams;

    if (params.get('audit') === '1') {
      const byCorpus = pending.reduce<Record<string, number>>((counts, item) => {
        counts[item.corpus] = (counts[item.corpus] ?? 0) + 1;
        return counts;
      }, {});
      return NextResponse.json({
        status: 'audit',
        totalLocalDocuments: allSources.length,
        eligible: eligible.length,
        indexed: eligible.length - pending.length,
        pending: pending.length,
        pendingByCorpus: byCorpus,
        vectorReadiness: getFootballVectorReadiness(),
      });
    }

    const batch = Number(params.get('batch'));
    const totalBatches = Math.ceil(eligible.length / BATCH_SIZE);
    if (
      !Number.isInteger(batch) ||
      batch < 1 ||
      batch > Math.max(1, totalBatches)
    ) {
      return NextResponse.json(
        { error: 'batch_out_of_range', expected: totalBatches, pending: pending.length },
        { status: 400 },
      );
    }

    const selected = eligible
      .slice((batch - 1) * BATCH_SIZE, batch * BATCH_SIZE)
      .filter((source) => source.vectorIndex?.indexed !== true);
    if (params.get('dryRun') === '1') {
      return NextResponse.json({
        status: 'dry_run',
        batch,
        totalBatches,
        totalLocalDocuments: allSources.length,
        eligible: eligible.length,
        pending: pending.length,
        selected: selected.map((source) => ({
          title: source.title,
          corpus: source.corpus,
          sourceKind: source.sourceKind,
          characters: source.content.length,
          sourceUrl: source.sourceUrl,
        })),
        vectorReadiness: getFootballVectorReadiness(),
      });
    }

    const results = [];
    for (const source of selected) {
      const document = buildLocalDocument(source);
      let vectorIndex: {
        indexed: boolean;
        reason: string | null;
        chunks: number;
      };
      try {
        vectorIndex = await indexFootballDocumentVectors(document);
      } catch {
        vectorIndex = {
          indexed: false,
          reason: 'vector_provider_error',
          chunks: 0,
        };
      }

      const now = new Date().toISOString();
      await collection.updateOne(
        { _id: source._id },
        { $set: { ...document, vectorIndex, updatedAt: now } },
      );

      let audit = {
        recorded: false,
        reason: 'audit_not_attempted' as string | null,
      };
      try {
        const auditResult = await recordFootballDocumentIngestionAudit({
          document,
          documentId: document.documentId,
          inserted: false,
          duplicate: true,
          vectorIndex,
        });
        audit = { recorded: auditResult.recorded, reason: auditResult.reason };
      } catch {
        audit = { recorded: false, reason: 'prisma_postgres_error' };
      }

      results.push({
        title: source.title,
        corpus: source.corpus,
        documentId: document.documentId,
        vectorIndex,
        auditRecorded: audit.recorded,
        auditReason: audit.reason,
      });
    }

    const indexed = results.filter((item) => item.vectorIndex.indexed).length;
    const audited = results.filter((item) => item.auditRecorded).length;
    const complete = indexed === results.length && audited === results.length;
    return NextResponse.json(
      {
        status: complete ? 'persisted_and_indexed' : 'partial',
        batch,
        totalBatches,
        processed: results.length,
        indexed,
        audited,
        failed: results.length - indexed,
        results,
      },
      { status: complete ? 200 : 207 },
    );
  } catch (error) {
    return NextResponse.json(
      {
        error: 'local_document_index_batch_failed',
        message: error instanceof Error ? error.message.slice(0, 500) : 'unknown',
      },
      { status: 503 },
    );
  }
}
