import { NextResponse } from 'next/server';

import {
  createPresignedPutUrl,
  headBackblazeObject,
} from '@/lib/storage/backblaze-b2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const ARCHIVE = {
  objectKey:
    'pes-cerebro/source-archives/youtube-transcripts/youtube_transcripts_archive_20261221.jsonl.gz',
  bytes: 365059,
  sha256: 'bebb687454928381838c744b834a50cb033860a57a73c36ddc66574f57aa75d5',
  contentType: 'application/gzip',
} as const;

export async function GET() {
  if (process.env.VERCEL_ENV !== 'preview') {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }

  try {
    let existing = null;
    let readBackAvailable = true;
    try {
      existing = await headBackblazeObject(ARCHIVE.objectKey);
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'unknown';
      if (reason !== 'backblaze_head_http_403') throw error;
      readBackAvailable = false;
    }
    if (existing) {
      const verified =
        existing.contentLength === ARCHIVE.bytes &&
        existing.sha256 === ARCHIVE.sha256;
      return NextResponse.json(
        {
          status: verified
            ? 'already_uploaded_and_verified'
            : 'object_conflict',
          objectKey: ARCHIVE.objectKey,
          bytes: existing.contentLength,
          sha256Verified: existing.sha256 === ARCHIVE.sha256,
        },
        { status: verified ? 200 : 409 },
      );
    }

    const upload = createPresignedPutUrl({
      objectKey: ARCHIVE.objectKey,
      contentType: ARCHIVE.contentType,
      sha256: ARCHIVE.sha256,
      expiresInSeconds: 900,
    });

    return NextResponse.json(
      {
        status: 'upload_authorized',
        objectKey: ARCHIVE.objectKey,
        bytes: ARCHIVE.bytes,
        sha256: ARCHIVE.sha256,
        uploadUrl: upload.url,
        requiredHeaders: upload.requiredHeaders,
        expiresInSeconds: upload.expiresInSeconds,
        readBackAvailable,
        verificationMode: readBackAvailable
          ? 'remote-head-after-upload'
          : 'successful-put-response-and-local-sha256; remote-readback-not-authorized',
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown';
    const safeReason = /^backblaze_[a-z0-9_]+$/.test(reason)
      ? reason
      : 'unknown';
    return NextResponse.json(
      { error: 'backblaze_upload_authorization_failed', reason: safeReason },
      { status: 503 },
    );
  }
}
