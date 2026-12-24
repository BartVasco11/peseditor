import { Buffer } from 'node:buffer';
import { createHash, timingSafeEqual } from 'node:crypto';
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

function hasValidLocalIngestionSecret(request: Request): boolean {
  const expected = process.env.PES_LOCAL_INGESTION_SECRET ?? '';
  const authorization = request.headers.get('authorization') ?? '';
  const provided = authorization.match(/^Bearer\\s+(.+)$/i)?.[1] ?? '';
  if (!expected || !provided) return false;
  const expectedBytes = Buffer.from(expected, 'utf8');
  const providedBytes = Buffer.from(provided, 'utf8');
  return (
    expectedBytes.length === providedBytes.length &&
    timingSafeEqual(expectedBytes, providedBytes)
  );
}

type B2Bucket = { id?: string; name?: string | null };
type B2Auth = {
  apiUrl: string;
  downloadUrl: string;
  buckets: B2Bucket[];
  capabilities: string[];
  namePrefix: string | null;
  configuredBucket: string;
};

async function authorizeBackblaze(): Promise<B2Auth> {
  const keyId = process.env.BACKBLAZE_B2_KEY_ID;
  const applicationKey = process.env.BACKBLAZE_B2_APPLICATION_KEY;
  const configuredBucket = process.env.BACKBLAZE_B2_BUCKET;
  if (!keyId || !applicationKey || !configuredBucket) {
    throw new Error('backblaze_credentials_or_bucket_not_configured');
  }

  const response = await fetch(
    'https://api.backblazeb2.com/b2api/v4/b2_authorize_account',
    {
      headers: {
        Authorization: `Basic ${Buffer.from(`${keyId}:${applicationKey}`).toString('base64')}`,
      },
      cache: 'no-store',
    },
  );
  if (!response.ok) {
    throw new Error(`backblaze_authorize_http_${response.status}`);
  }

  const result = (await response.json()) as {
    apiInfo?: {
      storageApi?: {
        apiUrl?: string;
        downloadUrl?: string;
        allowed?: {
          buckets?: B2Bucket[];
          capabilities?: string[];
          namePrefix?: string | null;
        };
      };
    };
  };
  const storage = result.apiInfo?.storageApi;
  if (!storage?.apiUrl || !storage.downloadUrl) {
    throw new Error('backblaze_authorization_response_incomplete');
  }

  return {
    apiUrl: storage.apiUrl,
    downloadUrl: storage.downloadUrl,
    buckets: storage.allowed?.buckets ?? [],
    capabilities: storage.allowed?.capabilities ?? [],
    namePrefix: storage.allowed?.namePrefix ?? null,
    configuredBucket,
  };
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
  let authorization: B2Auth;
  try {
    authorization = await authorizeBackblaze();
  } catch (error) {
    return NextResponse.json(
      {
        status: 'authorization_failed',
        failure: error instanceof Error ? error.message : 'unknown',
      },
      { status: 503 },
    );
  }

  const bucketAllowed = authorization.buckets.some(
    (bucket) => bucket.name === authorization.configuredBucket,
  );
  if (!bucketAllowed) {
    return NextResponse.json(
      { status: 'bucket_not_allowed_for_application_key' },
      { status: 403 },
    );
  }

  if (params.get('capabilities') === '1') {
    return NextResponse.json({
      status: 'authorized',
      capabilities: authorization.capabilities,
      namePrefix: authorization.namePrefix,
      configuredBucket: authorization.configuredBucket,
      apiUrlHost: new URL(authorization.apiUrl).host,
      downloadUrlHost: new URL(authorization.downloadUrl).host,
      readFiles: authorization.capabilities.includes('readFiles'),
      writeFiles: authorization.capabilities.includes('writeFiles'),
      deleteFiles: authorization.capabilities.includes('deleteFiles'),
    });
  }

  if (params.get('run') !== '1') {
    return NextResponse.json(
      { error: 'set_run_1_to_execute_smoke_test' },
      { status: 400 },
    );
  }

  const body = JSON.stringify({
    service: 'backblaze-b2',
    purpose: 'pes-crud-live-smoke-test',
    createdAt: new Date().toISOString(),
  });
  const sha256 = createHash('sha256').update(body).digest('hex');
  const configuredPrefix = authorization.namePrefix ?? 'pes-cerebro/';
  const prefix = configuredPrefix.endsWith('/')
    ? configuredPrefix
    : configuredPrefix + '/';
  const objectKey = `${prefix}healthchecks/smoke-tests/${sha256}.json`;
  const contentLength = Buffer.byteLength(body);

  let uploaded = false;
  let putStatus: number | null = null;
  let s3HeadVerified = false;
  let s3GetStatus: number | null = null;
  let s3ContentVerified = false;
  let deleteSucceeded = false;
  let objectExistsAfterDelete: boolean | null = null;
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
      body,
      cache: 'no-store',
    });
    putStatus = putResponse.status;
    if (!putResponse.ok) {
      throw new Error(`backblaze_put_http_${putResponse.status}`);
    }
    uploaded = true;

    const head = await headBackblazeObject(objectKey);
    s3HeadVerified = Boolean(
      head &&
        head.contentLength === contentLength &&
        head.contentType === 'application/json' &&
        head.sha256 === sha256,
    );
    if (!s3HeadVerified) {
      throw new Error('backblaze_head_integrity_mismatch');
    }

    const download = await fetch(
      createPresignedGetUrl({ objectKey, expiresInSeconds: 300 }),
      { cache: 'no-store' },
    );
    s3GetStatus = download.status;
    const downloaded = download.ok ? await download.text() : '';
    s3ContentVerified = download.ok && downloaded === body;
    if (!s3ContentVerified) {
      throw new Error('backblaze_download_integrity_mismatch');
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
        objectExistsAfterDelete =
          (await headBackblazeObject(objectKey)) !== null;
      } catch {
        objectExistsAfterDelete = null;
      }
    }
  }

  if (!deleteSucceeded || objectExistsAfterDelete !== false) {
    failure ??= 'backblaze_delete_verification_failed';
  }

  const passed =
    failure === null &&
    uploaded &&
    s3HeadVerified &&
    s3ContentVerified &&
    deleteSucceeded &&
    objectExistsAfterDelete === false;

  return NextResponse.json(
    {
      status: passed ? 'passed' : 'failed',
      objectKey,
      configuredBucket: authorization.configuredBucket,
      namePrefix: authorization.namePrefix,
      capabilities: authorization.capabilities,
      contentLength,
      putStatus,
      s3HeadVerified,
      s3GetStatus,
      s3ContentVerified,
      deleteSucceeded,
      objectExistsAfterDelete,
      failure,
    },
    { status: passed ? 200 : 503 },
  );
}
