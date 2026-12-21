import { timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';

import {
  createPresignedPutUrl,
  validateBackblazeObjectKey,
} from '@/lib/storage/backblaze-b2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function hasValidLocalIngestionSecret(request: Request): boolean {
  const expected = process.env.PES_LOCAL_INGESTION_SECRET ?? '';
  const authorization = request.headers.get('authorization') ?? '';
  const provided = authorization.match(/^Bearer\\s+(.+)$/i)?.[1] ?? '';
  if (!expected || !provided) return false;
  const expectedBytes = Buffer.from(expected, 'utf8');
  const providedBytes = Buffer.from(provided, 'utf8');
  return expectedBytes.length === providedBytes.length && timingSafeEqual(expectedBytes, providedBytes);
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
  const objectKeyInput = params.get('objectKey') ?? '';
  const contentType = params.get('contentType') ?? 'application/octet-stream';
  const sha256 = params.get('sha256') ?? '';
  const requestedExpiry = Number(params.get('expiresInSeconds') ?? 3600);
  const expiresInSeconds = Number.isInteger(requestedExpiry)
    ? Math.min(604800, Math.max(900, requestedExpiry))
    : 3600;
  try {
    const objectKey = validateBackblazeObjectKey(objectKeyInput);
    if (
      !objectKey.startsWith('pes-cerebro/source-archives/') &&
      !objectKey.startsWith('pes-cerebro/source-documents/') &&
      !objectKey.startsWith('pes-cerebro/source-assets/')
    ) {
      return NextResponse.json({ error: 'object_key_prefix_not_allowed' }, { status: 400 });
    }
    const upload = createPresignedPutUrl({
      objectKey,
      contentType,
      sha256,
      expiresInSeconds,
    });
    return NextResponse.json({
      status: 'upload_authorized',
      objectKey,
      uploadUrl: upload.url,
      requiredHeaders: upload.requiredHeaders,
      expiresInSeconds: upload.expiresInSeconds,
    });
  } catch (error) {
    return NextResponse.json(
      {
        error: 'backblaze_import_url_failed',
        message: error instanceof Error ? error.message.slice(0, 300) : 'unknown',
      },
      { status: 400 },
    );
  }
}
