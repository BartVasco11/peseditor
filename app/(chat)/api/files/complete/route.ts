import { auth } from '@/app/(auth)/auth';
import { getPESMongoDb } from '@/lib/ingestion/mongodb';
import {
  findChatFileAssetByHash,
  persistChatFileAsset,
} from '@/lib/storage/chat-file-store';
import {
  headBackblazeObject,
  validateBackblazeObjectKey,
} from '@/lib/storage/backblaze-b2';
import { NextResponse } from 'next/server';
import { z } from 'zod';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

const MAX_METADATA_BYTES = 12_000;
const CompleteUploadSchema = z.object({
  filename: z.string().trim().min(1).max(255),
  contentType: z.enum(['image/jpeg', 'image/png', 'image/webp']),
  sizeBytes: z
    .number()
    .int()
    .positive()
    .max(5 * 1024 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i),
  objectKey: z.string().trim().min(1).max(1024),
});

export async function POST(request: Request) {
  const session = await auth();

  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const rawBody = await request.text();
  if (new TextEncoder().encode(rawBody).byteLength > MAX_METADATA_BYTES) {
    return NextResponse.json(
      { error: 'Upload completion metadata exceeds 12 KB.' },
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

  const parsed = CompleteUploadSchema.safeParse(payload);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: 'Invalid upload completion metadata.',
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
    !objectKey.startsWith('pes-cerebro/chat-attachments/') ||
    !objectKey.includes(`/${sha256}-`)
  ) {
    return NextResponse.json(
      { error: 'Object key does not match the authorized file.' },
      { status: 400 },
    );
  }

  try {
    const db = await getPESMongoDb();
    const existing = await findChatFileAssetByHash(db, session.user.id, sha256);

    if (existing) {
      const url = `/api/files/${String(existing._id)}`;
      return NextResponse.json({
        status: 'duplicate',
        persisted: true,
        url,
        downloadUrl: url,
        pathname: existing.objectKey,
        contentType: existing.contentType,
        assetId: String(existing._id),
        duplicate: true,
      });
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

    const saved = await persistChatFileAsset(db, {
      filename: input.filename,
      contentType: input.contentType,
      sizeBytes: input.sizeBytes,
      sha256,
      objectKey,
      bucket: process.env.BACKBLAZE_B2_BUCKET ?? '',
      storageProvider: 'backblaze_b2',
      uploadedBy: session.user.id,
      createdAt: new Date().toISOString(),
    });

    const url = `/api/files/${saved.assetId}`;
    return NextResponse.json(
      {
        status: saved.duplicate ? 'duplicate' : 'persisted',
        persisted: true,
        url,
        downloadUrl: url,
        pathname: saved.record?.objectKey ?? objectKey,
        contentType: input.contentType,
        assetId: saved.assetId,
        duplicate: saved.duplicate,
      },
      { status: saved.duplicate ? 200 : 201 },
    );
  } catch (error) {
    const reason =
      error instanceof Error
        ? error.message
        : 'unknown_chat_file_completion_error';
    console.error('Chat file upload completion failed.', reason);
    return NextResponse.json(
      {
        error:
          reason === 'backblaze_b2_not_configured'
            ? 'Backblaze B2 credentials are not configured.'
            : 'Unable to verify and persist the uploaded file.',
      },
      { status: reason === 'backblaze_b2_not_configured' ? 503 : 502 },
    );
  }
}
