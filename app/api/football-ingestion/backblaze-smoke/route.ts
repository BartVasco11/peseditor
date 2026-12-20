import { Buffer } from 'node:buffer';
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


async function authorizeBackblaze() {
  const keyId = process.env.BACKBLAZE_B2_KEY_ID;
  const applicationKey = process.env.BACKBLAZE_B2_APPLICATION_KEY;
  if (!keyId || !applicationKey) {
    throw new Error('backblaze_credentials_not_configured');
  }
  const response = await fetch(
    'https://api.backblazeb2.com/b2api/v4/b2_authorize_account',
    {
      headers: {
        Authorization: 'Basic ' + Buffer.from(keyId + ':' + applicationKey).toString('base64'),
      },
      cache: 'no-store',
    },
  );
  if (!response.ok) {
    throw new Error('backblaze_authorize_http_' + response.status);
  }
  const result = (await response.json()) as {
    apiInfo?: {
      storageApi?: {
        allowed?: {
          buckets?: Array<{ id?: string; name?: string | null }>;
          capabilities?: string[];
          namePrefix?: string | null;
        };
      };
    };
  };
  const allowed = result.apiInfo?.storageApi?.allowed;
  return {
    buckets: allowed?.buckets ?? [],
    capabilities: allowed?.capabilities ?? [],
    namePrefix: allowed?.namePrefix ?? null,
    configuredBucket: process.env.BACKBLAZE_B2_BUCKET ?? null,
  };
}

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
  const params = new URL(request.url).searchParams;
  if (params.get('capabilities') === '1') {
    try {
      const authorization = await authorizeBackblaze();
      return NextResponse.json({
        status: 'authorized',
        ...authorization,
        readFiles: authorization.capabilities.includes('readFiles'),
        writeFiles: authorization.capabilities.includes('writeFiles'),
        deleteFiles: authorization.capabilities.includes('deleteFiles'),
      });
    } catch (error) {
      return NextResponse.json(
        { status: 'authorization_failed', failure: error instanceof Error ? error.message : 'unknown' },
        { status: 503 },
      );
    }
  }
  if (params.get('run') !== '1') {
    return NextResponse.json({ error: 'set_run_1_to_execute_smoke_test' }, { status: 400 });
  }

  const authorization = await authorizeBackblaze();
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
      capabilities: authorization.capabilities,
      allowedBucketName: authorization.bucketName,
      configuredBucket: authorization.configuredBucket,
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
