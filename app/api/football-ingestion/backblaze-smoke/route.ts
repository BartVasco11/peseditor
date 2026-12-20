import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import {
  createPresignedGetUrl,
  createPresignedPutUrl,
  deleteBackblazeObject,
  headBackblazeObject,
} from '@/lib/storage/backblaze-b2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function GET(request: Request) {
  if (process.env.VERCEL_ENV === 'production') {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }
  if (!process.env.GLAVISTED_INDEX_SECRET) {
    return NextResponse.json(
      { error: 'preview_ingestion_secret_not_configured' },
      { status: 503 },
    );
  }
  if (new URL(request.url).searchParams.get('run') !== '1') {
    return NextResponse.json({ error: 'set_run_1_to_execute_smoke_test' }, { status: 400 });
  }

  const content = JSON.stringify({
    service: 'backblaze-b2',
    purpose: 'pes-crud-live-smoke-test',
    createdAt: new Date().toISOString(),
  });
  const sha256 = createHash('sha256').update(content).digest('hex');
  const objectKey = `smoke-tests/pes-crud/${sha256}.json`;
  const contentLength = new TextEncoder().encode(content).length;

  let uploaded = false;
  let putStatus: number | null = null;
  let head: Awaited<ReturnType<typeof headBackblazeObject>> = null;
  let downloadStatus: number | null = null;
  let contentVerified = false;
  let deleteSucceeded = false;
  let existsAfterDelete: boolean | null = null;
  let failure: string | null = null;

  try {
    const upload = createPresignedPutUrl({
      objectKey,
      contentType: 'application/json',
      sha256,
      expiresInSeconds: 300,
    });
    const putResponse = await fetch(upload.url, {
      method: 'PUT',
      headers: upload.requiredHeaders,
      body: content,
      cache: 'no-store',
    });
    putStatus = putResponse.status;
    if (!putResponse.ok) {
      throw new Error('backblaze_put_http_' + putResponse.status);
    }
    uploaded = true;

    head = await headBackblazeObject(objectKey);
    const downloadUrl = createPresignedGetUrl({
      objectKey,
      expiresInSeconds: 300,
    });
    const downloadResponse = await fetch(downloadUrl, { cache: 'no-store' });
    downloadStatus = downloadResponse.status;
    const downloadedContent = downloadResponse.ok
      ? await downloadResponse.text()
      : '';
    contentVerified =
      downloadResponse.ok &&
      downloadedContent === content &&
      head?.sha256 === sha256 &&
      head.contentLength === contentLength;
    if (!contentVerified) {
      throw new Error('backblaze_read_after_write_verification_failed');
    }
  } catch (error) {
    failure = error instanceof Error ? error.message.slice(0, 300) : 'unknown';
  } finally {
    if (uploaded) {
      try {
        deleteSucceeded = await deleteBackblazeObject(objectKey);
      } catch {
        deleteSucceeded = false;
      }
      try {
        existsAfterDelete = (await headBackblazeObject(objectKey)) !== null;
      } catch {
        existsAfterDelete = null;
      }
    }
  }

  const passed =
    failure === null &&
    uploaded &&
    contentVerified &&
    deleteSucceeded &&
    existsAfterDelete === false;
  return NextResponse.json(
    {
      status: passed ? 'passed' : 'failed',
      objectKey,
      contentLength,
      putStatus,
      head,
      downloadStatus,
      contentVerified,
      deleteSucceeded,
      existsAfterDelete,
      failure,
    },
    { status: passed ? 200 : 503 },
  );
}
