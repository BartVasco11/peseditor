import { auth } from '@/app/(auth)/auth';
import {
  FootballDocumentValidationError,
  normalizeFootballDocument,
  type NormalizedFootballDocument,
} from '@/lib/ingestion/football-document';
import { indexFootballDocumentVectors } from '@/lib/ai/football-vector';
import { getPESMongoDb, persistFootballDocument } from '@/lib/ingestion/mongodb';
import { recordFootballDocumentIngestionAudit } from '@/lib/ingestion/prisma-postgres-audit';
import {
  findVisualAssetByHash,
  persistVisualAsset,
} from '@/lib/ingestion/visual-asset-store';
import { VisualAssetCompleteRequestSchema } from '@/lib/ingestion/visual-asset';
import {
  headBackblazeObject,
  validateBackblazeObjectKey,
} from '@/lib/storage/backblaze-b2';
import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const MAX_REQUEST_BYTES = 3_000_000;

export async function POST(request: Request) {
  const session = await auth();

  if (!session?.user || session.user.type !== 'regular') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  if (process.env.FOOTBALL_INGESTION_ENABLED !== 'true') {
    return NextResponse.json(
      { error: 'Football asset ingestion is disabled in this environment.' },
      { status: 503 },
    );
  }

  const rawBody = await request.text();
  if (new TextEncoder().encode(rawBody).byteLength > MAX_REQUEST_BYTES) {
    return NextResponse.json(
      { error: 'Request body exceeds 3 MB.' },
      { status: 413 },
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json(
      { error: 'Request body must be valid JSON.' },
      { status: 400 },
    );
  }

  const parsed = VisualAssetCompleteRequestSchema.safeParse(payload);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: 'Invalid visual asset completion metadata.',
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      },
      { status: 400 },
    );
  }

  const input = parsed.data;
  const sha256 = input.sha256.toLowerCase();

  let objectKey: string;
  try {
    objectKey = validateBackblazeObjectKey(input.objectKey);
  } catch {
    return NextResponse.json(
      { error: 'Invalid Backblaze object key.' },
      { status: 400 },
    );
  }

  if (
    !objectKey.startsWith('pes-cerebro/source-assets/') ||
    !objectKey.includes('/' + sha256 + '-')
  ) {
    return NextResponse.json(
      { error: 'Object key does not match the authorized source asset.' },
      { status: 400 },
    );
  }

  const sourceUrl = input.sourcePageUrl ?? input.sourceUrl;
  let document: NormalizedFootballDocument | null = null;

  if (input.ocrText !== undefined) {
    if (!sourceUrl || !input.corpus) {
      return NextResponse.json(
        {
          error:
            'OCR text requires a sourceUrl or sourcePageUrl and a corpus.',
        },
        { status: 400 },
      );
    }

    try {
      document = normalizeFootballDocument({
        sourceUrl,
        sourceProvider: input.documentSourceProvider ?? input.sourceProvider,
        sourceKind: input.sourceKind,
        title: input.title ?? input.fileName,
        corpus: input.corpus,
        language: input.language ?? 'und',
        content: input.ocrText,
        collectedAt: new Date().toISOString(),
        curation: input.curation,
      });
    } catch (error) {
      if (error instanceof FootballDocumentValidationError) {
        return NextResponse.json(
          {
            error: error.message,
            issues: error.issues?.map((issue) => ({
              path: issue.path.join('.'),
              message: issue.message,
            })),
          },
          { status: 400 },
        );
      }

      return NextResponse.json(
        { error: 'Unable to validate OCR text for ingestion.' },
        { status: 400 },
      );
    }
  }

  try {
    const db = await getPESMongoDb();
    const existing = await findVisualAssetByHash(db, sha256);

    if (existing) {
      return NextResponse.json(
        {
          status: 'duplicate',
          persisted: true,
          duplicate: true,
          assetId: String(existing._id),
          objectKey: existing.objectKey,
          ocrDocumentId: existing.ocrDocumentId ?? null,
        },
        { status: 200 },
      );
    }

    const head = await headBackblazeObject(objectKey);
    if (!head) {
      return NextResponse.json(
        { error: 'Uploaded object was not found in Backblaze B2.' },
        { status: 409 },
      );
    }

    if (
      head.contentLength !== input.sizeBytes ||
      head.contentType?.toLowerCase() !== input.contentType.toLowerCase() ||
      head.sha256?.toLowerCase() !== sha256
    ) {
      return NextResponse.json(
        {
          error:
            'Backblaze object metadata does not match the submitted size, MIME type, or SHA-256.',
        },
        { status: 422 },
      );
    }

    const now = new Date().toISOString();
    const asset = await persistVisualAsset(db, {
      fileName: input.fileName,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      sha256,
      sourceProvider: input.sourceProvider,
      sourceKind: input.sourceKind,
      assetType: input.assetType,
      sourceUrl: input.sourceUrl,
      sourcePageUrl: input.sourcePageUrl,
      corpus: input.corpus,
      title: input.title,
      language: input.language,
      width: input.width,
      height: input.height,
      objectKey,
      storageProvider: 'backblaze_b2',
      bucket: process.env.BACKBLAZE_B2_BUCKET ?? '',
      metadata: input.metadata,
      ocrCandidateCount:
        input.ocrCandidateCount ?? input.ocrCandidates?.length ?? 0,
      ocrCandidates: input.ocrCandidates,
      nameValidationStatus: input.nameValidationStatus,
      positionCodeValidationStatus: input.positionCodeValidationStatus,
      nationalityCodeValidationStatus:
        input.nationalityCodeValidationStatus,
      curation: input.curation,
      collectedAt: now,
      createdAt: now,
      updatedAt: now,
    });

    if (asset.duplicate) {
      return NextResponse.json(
        {
          status: 'duplicate',
          persisted: true,
          duplicate: true,
          assetId: asset.assetId,
          objectKey: asset.objectKey,
        },
        { status: 200 },
      );
    }

    if (!document) {
      return NextResponse.json(
        {
          status: 'persisted',
          persisted: true,
          inserted: asset.inserted,
          duplicate: false,
          assetId: asset.assetId,
          objectKey: asset.objectKey,
          storageProvider: 'backblaze_b2',
          ocrStatus: 'not_provided',
        },
        { status: 201 },
      );
    }

    const documentResult = await persistFootballDocument(document);
    let vectorIndex = {
      indexed: false,
      reason: 'indexing_not_attempted' as string | null,
      chunks: 0,
    };

    try {
      vectorIndex = await indexFootballDocumentVectors(document);
    } catch (error) {
      console.error(
        'Visual asset OCR vector indexing failed.',
        error instanceof Error ? error.message : 'Unknown vector error.',
      );
      vectorIndex = {
        indexed: false,
        reason: 'vector_provider_error',
        chunks: 0,
      };
    }

    let prismaAudit = {
      recorded: false,
      reason: 'audit_not_attempted' as string | null,
      entityPersisted: false,
      entityReason: 'not_applicable' as string | null,
    };

    try {
      prismaAudit = await recordFootballDocumentIngestionAudit({
        document,
        documentId: documentResult.documentId,
        inserted: documentResult.inserted,
        duplicate: documentResult.duplicate,
        vectorIndex,
      });
    } catch (error) {
      console.error(
        'Visual asset OCR ingestion audit failed.',
        error instanceof Error ? error.message : 'Unknown audit error.',
      );
      prismaAudit = {
        recorded: false,
        reason: 'prisma_postgres_error',
        entityPersisted: false,
        entityReason: 'not_applicable',
      };
    }

    await db.collection('football_visual_assets').updateOne(
      { sha256 },
      {
        $set: {
          ocrDocumentId: documentResult.documentId,
          ocrStatus: documentResult.inserted
            ? 'ocr_document_persisted'
            : 'ocr_document_duplicate',
          vectorIndex,
          prismaAudit,
          updatedAt: new Date().toISOString(),
        },
      },
    );

    return NextResponse.json(
      {
        status: 'persisted',
        persisted: true,
        inserted: asset.inserted,
        duplicate: false,
        assetId: asset.assetId,
        objectKey,
        storageProvider: 'backblaze_b2',
        ocrStatus: documentResult.inserted
          ? 'ocr_document_persisted'
          : 'ocr_document_duplicate',
        documentId: documentResult.documentId,
        vectorIndex,
        prismaAudit,
      },
      { status: 201 },
    );
  } catch (error) {
    const reason =
      error instanceof Error ? error.message : 'unknown_asset_completion_error';
    console.error('Backblaze asset completion failed.', reason);

    return NextResponse.json(
      {
        error:
          reason === 'backblaze_b2_not_configured'
            ? 'Backblaze B2 credentials are not configured for this environment.'
            : 'Unable to verify or persist the Backblaze asset.',
      },
      { status: 503 },
    );
  }
}
