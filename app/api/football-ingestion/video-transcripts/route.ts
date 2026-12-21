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

const COLLECTION_NAME = 'football_document_ingestion';
const BATCH_SIZE = 4;

type StoredTranscript = {
  _id: ObjectId;
  documentId?: string;
  contentHash?: string;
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

function approveTranscriptCuration(
  value: Record<string, unknown> | undefined,
): NonNullable<NormalizedFootballDocument['curation']> {
  const curation = value ?? {};
  const reviewFlags = new Set([
    ...stringArray(curation.reviewFlags),
    'automated_transcript_not_fact_checked',
  ]);

  return {
    reviewStatus:
      curation.reviewStatus === 'approved_for_ingestion'
        ? 'approved_for_ingestion'
        : 'pending_review',
    verificationStatus: 'unverified_source_content',
    reliability: 'low',
    sourceParagraphs: [],
    sourceTiers:
      stringArray(curation.sourceTiers).length > 0
        ? stringArray(curation.sourceTiers)
        : ['primary_video_caption'],
    captureMethod:
      textField(curation.captureMethod) ?? 'YouTube transcript capture',
    captureCompleteness:
      textField(curation.captureCompleteness) ??
      'transcript_available_not_independently_verified',
    curatorialUse:
      textField(curation.curatorialUse) ??
      'Football knowledge corpus; automated transcript not fact-checked',
    reviewFlags: [...reviewFlags],
  };
}

function buildTranscriptDocument(
  source: StoredTranscript,
): NormalizedFootballDocument {
  return normalizeFootballDocument({
    sourceUrl: source.sourceUrl,
    sourceProvider: source.sourceProvider,
    title: source.title,
    content: source.content,
    language: source.language,
    corpus: source.corpus,
    sourceKind: 'youtube_video_transcript',
    collectedAt: source.collectedAt,
    relatedSources: source.relatedSources ?? [],
    curation: approveTranscriptCuration(source.curation),
  });
}

function hasValidBatchSecret(request: Request, expected: string): boolean {
  const provided =
    request.headers.get('authorization')?.match(/^Bearer\\s+(.+)$/i)?.[1] ?? '';
  if (!provided) return false;
  const expectedBytes = Buffer.from(expected, 'utf8');
  const providedBytes = Buffer.from(provided, 'utf8');
  return (
    expectedBytes.length === providedBytes.length &&
    timingSafeEqual(expectedBytes, providedBytes)
  );
}

export async function GET(request: Request) {
  if (process.env.VERCEL_ENV === 'production') {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }
  if (process.env.FOOTBALL_INGESTION_ENABLED !== 'true') {
    return NextResponse.json(
      { error: 'football_ingestion_disabled' },
      { status: 503 },
    );
  }
  const expectedSecret =
    process.env.FOOTBALL_INGESTION_BATCH_SECRET ??
    process.env.PES_LOCAL_INGESTION_SECRET ??
    process.env.GLAVISTED_INDEX_SECRET ??
    '';
  if (!expectedSecret) {
    return NextResponse.json(
      { error: 'preview_ingestion_secret_not_configured' },
      { status: 503 },
    );
  }
  if (!hasValidBatchSecret(request, expectedSecret)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }

  try {
    const db = await getPESMongoDb();
    const collection = db.collection<StoredTranscript>(COLLECTION_NAME);
    const allSources = await collection
      .find({ sourceKind: 'youtube_video_transcript' })
      .sort({ sourceUrl: 1 })
      .toArray();
    const pending = allSources.filter(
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
        totalTranscripts: allSources.length,
        indexed: allSources.length - pending.length,
        pending: pending.length,
        pendingByCorpus: byCorpus,
        vectorReadiness: getFootballVectorReadiness(),
      });
    }

    const batch = Number(params.get('batch'));
    const totalBatches = Math.ceil(allSources.length / BATCH_SIZE);
    const dryRun = params.get('dryRun') === '1';
    if (
      !Number.isInteger(batch) ||
      batch < 1 ||
      batch > Math.max(1, totalBatches)
    ) {
      return NextResponse.json(
        {
          error: 'batch_out_of_range',
          expected: totalBatches,
          pending: pending.length,
        },
        { status: 400 },
      );
    }

    const selected = allSources
      .slice((batch - 1) * BATCH_SIZE, batch * BATCH_SIZE)
      .filter((source) => source.vectorIndex?.indexed !== true);
    if (dryRun) {
      return NextResponse.json({
        status: 'dry_run',
        batch,
        totalBatches,
        totalTranscripts: allSources.length,
        pending: pending.length,
        selected: selected.map((source) => ({
          title: source.title,
          sourceUrl: source.sourceUrl,
          corpus: source.corpus,
          sourceProvider: source.sourceProvider,
          characters: source.content.length,
        })),
        vectorReadiness: getFootballVectorReadiness(),
      });
    }

    const results = [];
    for (const source of selected) {
      const document = buildTranscriptDocument(source);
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
        {
          $set: {
            ...document,
            vectorIndex,
            updatedAt: now,
          },
        },
      );

      let audit = {
        recorded: false,
        reason: 'audit_not_attempted' as string | null,
        entityPersisted: false,
        entityReason: 'not_applicable' as string | null,
      };
      try {
        audit = await recordFootballDocumentIngestionAudit({
          document,
          documentId: document.documentId,
          inserted: false,
          duplicate: true,
          vectorIndex,
        });
      } catch {
        audit = {
          recorded: false,
          reason: 'prisma_postgres_error',
          entityPersisted: false,
          entityReason: 'not_applicable',
        };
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
        error: 'video_transcript_index_batch_failed',
        message:
          error instanceof Error ? error.message.slice(0, 500) : 'unknown',
      },
      { status: 503 },
    );
  }
}
