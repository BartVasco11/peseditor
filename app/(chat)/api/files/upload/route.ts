import { createHash } from 'node:crypto';

import { auth } from '@/app/(auth)/auth';
import { getPESMongoDb } from '@/lib/ingestion/mongodb';
import { findChatFileAssetByHash } from '@/lib/storage/chat-file-store';
import {
  createPresignedPutUrl,
  validateBackblazeObjectKey,
} from '@/lib/storage/backblaze-b2';
import { NextResponse } from 'next/server';
import { z } from 'zod';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const MAX_METADATA_BYTES = 12_000;
const MAX_SINGLE_PUT_BYTES = 5 * 1024 * 1024 * 1024;
const FileUploadIntentSchema = z.object({
  filename: z.string().trim().min(1).max(255),
  contentType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
  sizeBytes: z.number().int().positive().max(MAX_SINGLE_PUT_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i),
});

function safeFileName(value: string) {
  return (
    value
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .replace(/[^a-zA-Z0-9._-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(-120) || 'attachment'
  );
}

export async function POST(request: Request) {
  const session = await auth();

  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const rawBody = await request.text();
  if (new TextEncoder().encode(rawBody).byteLength > MAX_METADATA_BYTES) {
    return NextResponse.json(
      { error: 'Upload metadata exceeds 12 KB.' },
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

  const parsed = FileUploadIntentSchema.safeParse(payload);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: 'Invalid file metadata.',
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
  const uploadedBy = session.user.id;

  try {
    const db = await getPESMongoDb();
    const existing = await findChatFileAssetByHash(db, uploadedBy, sha256);

    if (existing) {
      const url = `/api/files/${String(existing._id)}`;
      return NextResponse.json({
        status: 'duplicate',
        alreadyExists: true,
        url,
        downloadUrl: url,
        pathname: existing.objectKey,
        contentType: existing.contentType,
        assetId: String(existing._id),
        duplicate: true,
      });
    }

    const userPartition = createHash('sha256')
      .update(uploadedBy)
      .digest('hex')
      .slice(0, 12);
    const objectKey = validateBackblazeObjectKey(
      [
        'pes-cerebro',
        'chat-attachments',
        String(new Date().getUTCFullYear()),
        userPartition,
        `${sha256}-${safeFileName(input.filename)}`,
      ].join('/'),
    );

    const presigned = createPresignedPutUrl({
      objectKey,
      contentType: input.contentType,
      sha256,
      expiresInSeconds: 900,
    });

    return NextResponse.json({
      status: 'upload_authorized',
      alreadyExists: false,
      objectKey,
      uploadUrl: presigned.url,
      requiredHeaders: presigned.requiredHeaders,
      expiresInSeconds: presigned.expiresInSeconds,
      maxSinglePutBytes: MAX_SINGLE_PUT_BYTES,
    });
  } catch (error) {
    const reason =
      error instanceof Error ? error.message : 'unknown_chat_file_upload_error';
    console.error('Chat file upload authorization failed.', reason);

    return NextResponse.json(
      {
        error:
          reason === 'backblaze_b2_not_configured'
            ? 'Backblaze B2 credentials are not configured.'
            : 'Unable to authorize the file upload.',
      },
      { status: reason === 'backblaze_b2_not_configured' ? 503 : 500 },
    );
  }
}
