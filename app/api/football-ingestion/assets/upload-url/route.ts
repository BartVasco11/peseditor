import { auth } from '@/app/(auth)/auth';
import {
  createPresignedPutUrl,
  validateBackblazeObjectKey,
} from '@/lib/storage/backblaze-b2';
import { getPESMongoDb } from '@/lib/ingestion/mongodb';
import { findVisualAssetByHash } from '@/lib/ingestion/visual-asset-store';
import { VisualAssetUploadRequestSchema } from '@/lib/ingestion/visual-asset';
import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const MAX_REQUEST_BYTES = 30_000;

function safeSegment(value: string) {
  return (
    value
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || 'source'
  );
}

function safeFileName(value: string) {
  return (
    value
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .replace(/[^a-zA-Z0-9._-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(-120) || 'asset.bin'
  );
}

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
      { error: 'Request body exceeds 30 KB.' },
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

  const parsed = VisualAssetUploadRequestSchema.safeParse(payload);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: 'Invalid visual asset upload metadata.',
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      },
      { status: 400 },
    );
  }

  const input = parsed.data;

  try {
    const db = await getPESMongoDb();
    const existing = await findVisualAssetByHash(db, input.sha256.toLowerCase());

    if (existing) {
      return NextResponse.json(
        {
          status: 'duplicate',
          alreadyExists: true,
          assetId: String(existing._id),
          objectKey: existing.objectKey,
          storageProvider: existing.storageProvider,
        },
        { status: 200 },
      );
    }

    const year = new Date().getUTCFullYear();
    const objectKey = validateBackblazeObjectKey(
      [
        'pes-cerebro',
        'source-assets',
        String(year),
        safeSegment(input.sourceProvider),
        input.sha256.slice(0, 2).toLowerCase(),
        input.sha256.toLowerCase() + '-' + safeFileName(input.fileName),
      ].join('/'),
    );

    const presigned = createPresignedPutUrl({
      objectKey,
      contentType: input.contentType,
      sha256: input.sha256.toLowerCase(),
      expiresInSeconds: 900,
    });

    return NextResponse.json(
      {
        status: 'upload_authorized',
        alreadyExists: false,
        objectKey,
        uploadUrl: presigned.url,
        requiredHeaders: presigned.requiredHeaders,
        expiresInSeconds: presigned.expiresInSeconds,
        maxSinglePutBytes: 5 * 1024 * 1024 * 1024,
      },
      { status: 200 },
    );
  } catch (error) {
    const reason =
      error instanceof Error ? error.message : 'unknown_asset_upload_error';
    console.error('Backblaze upload URL creation failed.', reason);

    return NextResponse.json(
      {
        error:
          reason === 'backblaze_b2_not_configured'
            ? 'Backblaze B2 credentials are not configured for this environment.'
            : 'Unable to authorize the Backblaze B2 upload.',
      },
      { status: reason === 'backblaze_b2_not_configured' ? 503 : 500 },
    );
  }
}
