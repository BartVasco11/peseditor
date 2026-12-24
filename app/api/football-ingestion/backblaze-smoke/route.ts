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
  const provided = authorization.match(/^Bearer\s+(.+)$/i)?.[1] ?? '';
  if (!expected || !provided) return false;
  const expectedBytes = Buffer.from(expected, 'utf8');
  const providedBytes = Buffer.from(provided, 'utf8');
  return (
    expectedBytes.length === providedBytes.length &&
    timingSafeEqual(expectedBytes, providedBytes)
  );
}

type B2Bucket = { id?: string; name?: string | null };
type B2File = { fileId?: string; fileName?: string; contentLength?: number };
type B2Auth = {
  accountId: string;
  authorizationToken: string;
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
    accountId?: string;
    authorizationToken?: string;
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
  if (
    !result.accountId ||
    !result.authorizationToken ||
    !storage?.apiUrl ||
    !storage.downloadUrl
  ) {
    throw new Error('backblaze_authorization_response_incomplete');
  }

  return {
    accountId: result.accountId,
    authorizationToken: result.authorizationToken,
    apiUrl: storage.apiUrl,
    downloadUrl: storage.downloadUrl,
    buckets: storage.allowed?.buckets ?? [],
    capabilities: storage.allowed?.capabilities ?? [],
    namePrefix: storage.allowed?.namePrefix ?? null,
    configuredBucket,
  };
}

async function postB2<T>(
  url: string,
  authorizationToken: string,
  body: Record<string, unknown>,
): Promise<{ status: number; ok: boolean; data: T | null }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: authorizationToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    cache: 'no-store',
  });
  const data = (await response.json().catch(() => null)) as T | null;
  return { status: response.status, ok: response.ok, data };
}

async function resolveBucketId(auth: B2Auth): Promise<string> {
  const allowedBucket = auth.buckets.find(
    (bucket) => bucket.name === auth.configuredBucket,
  );
  if (allowedBucket?.id) return allowedBucket.id;

  const listed = await postB2<{
    buckets?: Array<{ bucketId?: string; bucketName?: string }>;
  }>(`${auth.apiUrl}/b2api/v4/b2_list_buckets`, auth.authorizationToken, {
    accountId: auth.accountId,
    bucketName: auth.configuredBucket,
  });
  if (!listed.ok) {
    throw new Error(`backblaze_list_buckets_http_${listed.status}`);
  }
  const bucket = listed.data?.buckets?.find(
    (item) => item.bucketName === auth.configuredBucket,
  );
  if (!bucket?.bucketId)
    throw new Error('backblaze_configured_bucket_not_found');
  return bucket.bucketId;
}

async function listObject(
  auth: B2Auth,
  bucketId: string,
  objectKey: string,
): Promise<{ status: number; files: B2File[] }> {
  const result = await postB2<{ files?: B2File[] }>(
    `${auth.apiUrl}/b2api/v4/b2_list_file_names`,
    auth.authorizationToken,
    { bucketId, prefix: objectKey, maxFileCount: 10 },
  );
  return {
    status: result.status,
    files: result.ok ? (result.data?.files ?? []) : [],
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

  if (params.get('capabilities') === '1') {
    return NextResponse.json({
      status: 'authorized',
      buckets: authorization.buckets,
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

  const content = JSON.stringify({
    service: 'backblaze-b2',
    purpose: 'pes-crud-live-smoke-test',
    createdAt: new Date().toISOString(),
  });
  const sha256 = createHash('sha256').update(content).digest('hex');
  const objectKey = `pes-cerebro/healthchecks/smoke-tests/pes-crud/${sha256}.json`;
  const contentLength = new TextEncoder().encode(content).length;

  let uploaded = false;
  let putStatus: number | null = null;
  let s3HeadFound = false;
  let s3HeadError: string | null = null;
  let s3GetStatus: number | null = null;
  let s3ContentVerified = false;
  let nativeListStatus: number | null = null;
  let nativeListFound = false;
  let nativeDownloadStatus: number | null = null;
  let nativeContentVerified = false;
  let deleteSucceeded = false;
  let nativeExistsAfterDelete: boolean | null = null;
  let failure: string | null = null;
  let bucketId: string | null = null;
  let file: B2File | undefined;

  try {
    bucketId = await resolveBucketId(authorization);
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
      throw new Error(`backblaze_put_http_${putResponse.status}`);
    }
    uploaded = true;

    try {
      s3HeadFound = (await headBackblazeObject(objectKey)) !== null;
    } catch (error) {
      s3HeadError =
        error instanceof Error ? error.message.slice(0, 200) : 'unknown';
    }

    const s3DownloadUrl = createPresignedGetUrl({
      objectKey,
      expiresInSeconds: 300,
    });
    const s3Download = await fetch(s3DownloadUrl, { cache: 'no-store' });
    s3GetStatus = s3Download.status;
    const s3Body = s3Download.ok ? await s3Download.text() : '';
    s3ContentVerified = s3Download.ok && s3Body === content;

    const nativeList = await listObject(authorization, bucketId, objectKey);
    nativeListStatus = nativeList.status;
    file = nativeList.files.find((item) => item.fileName === objectKey);
    nativeListFound = Boolean(file);

    if (nativeListFound) {
      const nativePath = objectKey
        .split('/')
        .map((segment) => encodeURIComponent(segment))
        .join('/');
      const nativeUrl = `${authorization.downloadUrl.replace(/\/$/, '')}/file/${encodeURIComponent(authorization.configuredBucket)}/${nativePath}`;
      const nativeDownload = await fetch(nativeUrl, {
        headers: { Authorization: authorization.authorizationToken },
        cache: 'no-store',
      });
      nativeDownloadStatus = nativeDownload.status;
      const nativeBody = nativeDownload.ok ? await nativeDownload.text() : '';
      nativeContentVerified = nativeDownload.ok && nativeBody === content;
    }
  } catch (error) {
    failure = error instanceof Error ? error.message.slice(0, 300) : 'unknown';
  } finally {
    if (uploaded) {
      if (file?.fileId) {
        const deletion = await postB2(
          `${authorization.apiUrl}/b2api/v4/b2_delete_file_version`,
          authorization.authorizationToken,
          { fileId: file.fileId, fileName: objectKey },
        ).catch(() => null);
        deleteSucceeded = Boolean(deletion?.ok);
      }
      if (!deleteSucceeded) {
        try {
          deleteSucceeded = await deleteBackblazeObject(objectKey);
        } catch {
          deleteSucceeded = false;
        }
      }
      if (bucketId) {
        try {
          const after = await listObject(authorization, bucketId, objectKey);
          nativeExistsAfterDelete = after.files.some(
            (item) => item.fileName === objectKey,
          );
        } catch {
          nativeExistsAfterDelete = null;
        }
      }
    }
  }

  const passed =
    failure === null &&
    uploaded &&
    s3HeadFound &&
    s3ContentVerified &&
    nativeListFound &&
    nativeContentVerified &&
    deleteSucceeded &&
    nativeExistsAfterDelete === false;

  return NextResponse.json(
    {
      status: passed ? 'passed' : 'failed',
      objectKey,
      bucketId,
      configuredBucket: authorization.configuredBucket,
      capabilities: authorization.capabilities,
      contentLength,
      putStatus,
      s3HeadFound,
      s3HeadError,
      s3GetStatus,
      s3ContentVerified,
      nativeListStatus,
      nativeListFound,
      nativeDownloadStatus,
      nativeContentVerified,
      deleteSucceeded,
      nativeExistsAfterDelete,
      failure,
    },
    { status: passed ? 200 : 503 },
  );
}
