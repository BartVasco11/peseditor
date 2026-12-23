import 'server-only';

import { createHash, createHmac } from 'node:crypto';

type BackblazeConfig = {
  endpoint: URL;
  region: string;
  bucket: string;
  keyId: string;
  applicationKey: string;
};

export type PresignedUpload = {
  url: string;
  requiredHeaders: Record<string, string>;
  expiresInSeconds: number;
};

export type BackblazeObjectHead = {
  contentLength: number;
  contentType: string | null;
  sha256: string | null;
};

function getBackblazeConfig(
  access: 'read' | 'write' = 'write',
): BackblazeConfig {
  const endpointValue = process.env.BACKBLAZE_B2_ENDPOINT;
  const region = process.env.BACKBLAZE_B2_REGION;
  const bucket = process.env.BACKBLAZE_B2_BUCKET;
  const writeKeyId = process.env.BACKBLAZE_B2_KEY_ID;
  const writeApplicationKey = process.env.BACKBLAZE_B2_APPLICATION_KEY;
  const readKeyId = process.env.BACKBLAZE_B2_READ_KEY_ID;
  const readApplicationKey = process.env.BACKBLAZE_B2_READ_APPLICATION_KEY;

  if (access === 'read' && Boolean(readKeyId) !== Boolean(readApplicationKey)) {
    throw new Error('backblaze_b2_read_key_incomplete');
  }

  const useReadKey =
    access === 'read' && Boolean(readKeyId && readApplicationKey);
  const keyId = useReadKey ? readKeyId : writeKeyId;
  const applicationKey = useReadKey ? readApplicationKey : writeApplicationKey;

  if (!endpointValue || !region || !bucket || !keyId || !applicationKey) {
    throw new Error('backblaze_b2_not_configured');
  }

  const endpoint = new URL(endpointValue);
  if (
    endpoint.protocol !== 'https:' ||
    !endpoint.hostname.endsWith('backblazeb2.com')
  ) {
    throw new Error('backblaze_b2_endpoint_invalid');
  }

  return { endpoint, region, bucket, keyId, applicationKey };
}

export function validateBackblazeObjectKey(value: string) {
  const key = value.trim();
  if (
    !key ||
    key.startsWith('/') ||
    key.includes('..') ||
    key.includes('\\') ||
    key.includes('\0') ||
    key.length > 1024
  ) {
    throw new Error('backblaze_object_key_invalid');
  }
  return key;
}

function encodeRfc3986(value: string) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => {
    return '%' + character.charCodeAt(0).toString(16).toUpperCase();
  });
}

function encodeObjectKey(value: string) {
  return value.split('/').map(encodeRfc3986).join('/');
}

function objectPath(config: BackblazeConfig, objectKey: string) {
  return (
    '/' +
    encodeRfc3986(config.bucket) +
    '/' +
    encodeObjectKey(validateBackblazeObjectKey(objectKey))
  );
}

function sha256Hex(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function hmac(key: Buffer | string, value: string) {
  return createHmac('sha256', key).update(value).digest();
}

function signingKey(secret: string, dateStamp: string, region: string) {
  const dateKey = hmac('AWS4' + secret, dateStamp);
  const regionKey = hmac(dateKey, region);
  const serviceKey = hmac(regionKey, 's3');
  return hmac(serviceKey, 'aws4_request');
}

function amzTimestamp(date = new Date()) {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, '');
}

function canonicalQuery(parameters: Record<string, string>) {
  return Object.entries(parameters)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => {
      return encodeRfc3986(key) + '=' + encodeRfc3986(value);
    })
    .join('&');
}

function signatureFor(
  config: BackblazeConfig,
  amzDate: string,
  canonicalRequest: string,
) {
  const dateStamp = amzDate.slice(0, 8);
  const scope = dateStamp + '/' + config.region + '/s3/aws4_request';
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256Hex(canonicalRequest),
  ].join('\n');
  const signature = hmac(
    signingKey(config.applicationKey, dateStamp, config.region),
    stringToSign,
  ).toString('hex');

  return { scope, signature };
}

export function createPresignedPutUrl(input: {
  objectKey: string;
  contentType: string;
  sha256: string;
  expiresInSeconds?: number;
}): PresignedUpload {
  const config = getBackblazeConfig();
  const objectKey = validateBackblazeObjectKey(input.objectKey);
  const expiresInSeconds = input.expiresInSeconds ?? 900;

  if (
    !Number.isInteger(expiresInSeconds) ||
    expiresInSeconds < 60 ||
    expiresInSeconds > 604800
  ) {
    throw new Error('backblaze_presign_expiry_invalid');
  }

  if (!/^[a-f0-9]{64}$/i.test(input.sha256)) {
    throw new Error('backblaze_sha256_invalid');
  }

  const contentType = input.contentType.trim().toLowerCase();
  const host = config.endpoint.host;
  const path = objectPath(config, objectKey);
  const amzDate = amzTimestamp();
  const dateStamp = amzDate.slice(0, 8);
  const scope = dateStamp + '/' + config.region + '/s3/aws4_request';
  const signedHeaders = 'content-type;host;x-amz-meta-sha256';
  const parameters = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': config.keyId + '/' + scope,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresInSeconds),
    'X-Amz-SignedHeaders': signedHeaders,
  };
  const query = canonicalQuery(parameters);
  const canonicalHeaders =
    'content-type:' + contentType + '\n' +
    'host:' + host + '\n' +
    'x-amz-meta-sha256:' + input.sha256.toLowerCase() + '\n';
  const canonicalRequest = [
    'PUT',
    path,
    query,
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const result = signatureFor(config, amzDate, canonicalRequest);
  const url =
    config.endpoint.origin +
    path +
    '?' +
    query +
    '&X-Amz-Signature=' +
    result.signature;

  return {
    url,
    requiredHeaders: {
      'Content-Type': contentType,
      'x-amz-meta-sha256': input.sha256.toLowerCase(),
    },
    expiresInSeconds,
  };
}

export function createPresignedGetUrl(input: {
  objectKey: string;
  expiresInSeconds?: number;
}) {
  const config = getBackblazeConfig('read');
  const objectKey = validateBackblazeObjectKey(input.objectKey);
  const expiresInSeconds = input.expiresInSeconds ?? 900;

  if (
    !Number.isInteger(expiresInSeconds) ||
    expiresInSeconds < 60 ||
    expiresInSeconds > 604800
  ) {
    throw new Error('backblaze_presign_expiry_invalid');
  }

  const path = objectPath(config, objectKey);
  const amzDate = amzTimestamp();
  const dateStamp = amzDate.slice(0, 8);
  const scope = dateStamp + '/' + config.region + '/s3/aws4_request';
  const signedHeaders = 'host';
  const parameters = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': config.keyId + '/' + scope,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresInSeconds),
    'X-Amz-SignedHeaders': signedHeaders,
  };
  const query = canonicalQuery(parameters);
  const canonicalHeaders = 'host:' + config.endpoint.host + '\n';
  const canonicalRequest = [
    'GET',
    path,
    query,
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const result = signatureFor(config, amzDate, canonicalRequest);

  return (
    config.endpoint.origin +
    path +
    '?' +
    query +
    '&X-Amz-Signature=' +
    result.signature
  );
}

export async function deleteBackblazeObject(
  objectKey: string,
): Promise<boolean> {
  const config = getBackblazeConfig();
  const path = objectPath(config, objectKey);
  const url = config.endpoint.origin + path;
  const amzDate = amzTimestamp();
  const dateStamp = amzDate.slice(0, 8);
  const scope = dateStamp + '/' + config.region + '/s3/aws4_request';
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalHeaders =
    'host:' + config.endpoint.host + '\n' +
    'x-amz-content-sha256:UNSIGNED-PAYLOAD\n' +
    'x-amz-date:' + amzDate + '\n';
  const canonicalRequest = [
    'DELETE',
    path,
    '',
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const result = signatureFor(config, amzDate, canonicalRequest);
  const authorization =
    'AWS4-HMAC-SHA256 Credential=' +
    config.keyId +
    '/' +
    scope +
    ', SignedHeaders=' +
    signedHeaders +
    ', Signature=' +
    result.signature;

  const response = await fetch(url, {
    method: 'DELETE',
    headers: {
      Authorization: authorization,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
    },
    cache: 'no-store',
  });

  if (response.status === 404) return false;
  if (!response.ok) {
    throw new Error('backblaze_delete_http_' + response.status);
  }

  return true;
}

export async function headBackblazeObject(
  objectKey: string,
): Promise<BackblazeObjectHead | null> {
  const config = getBackblazeConfig('read');
  const path = objectPath(config, objectKey);
  const url = config.endpoint.origin + path;
  const amzDate = amzTimestamp();
  const dateStamp = amzDate.slice(0, 8);
  const scope = dateStamp + '/' + config.region + '/s3/aws4_request';
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalHeaders =
    'host:' + config.endpoint.host + '\n' +
    'x-amz-content-sha256:UNSIGNED-PAYLOAD\n' +
    'x-amz-date:' + amzDate + '\n';
  const canonicalRequest = [
    'HEAD',
    path,
    '',
    canonicalHeaders,
    signedHeaders,
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const result = signatureFor(config, amzDate, canonicalRequest);
  const authorization =
    'AWS4-HMAC-SHA256 Credential=' +
    config.keyId +
    '/' +
    scope +
    ', SignedHeaders=' +
    signedHeaders +
    ', Signature=' +
    result.signature;

  const response = await fetch(url, {
    method: 'HEAD',
    headers: {
      Authorization: authorization,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': 'UNSIGNED-PAYLOAD',
    },
    cache: 'no-store',
  });

  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error('backblaze_head_http_' + response.status);
  }

  return {
    contentLength: Number(response.headers.get('content-length') ?? 0),
    contentType: response.headers.get('content-type'),
    sha256: response.headers.get('x-amz-meta-sha256'),
  };
}

export async function verifyBackblazeObject(input: {
  objectKey: string;
  expectedSha256: string;
  expectedContentLength?: number;
}) {
  if (!/^[a-f0-9]{64}$/i.test(input.expectedSha256)) {
    throw new Error('backblaze_sha256_invalid');
  }

  const response = await fetch(
    createPresignedGetUrl({
      objectKey: input.objectKey,
      expiresInSeconds: 600,
    }),
    {
      cache: 'no-store',
      signal: AbortSignal.timeout(120_000),
    },
  );

  if (!response.ok) {
    throw new Error(`backblaze_download_http_${response.status}`);
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const contentLengthMatches =
    input.expectedContentLength === undefined
      ? null
      : bytes.byteLength === input.expectedContentLength;

  return {
    contentLength: bytes.byteLength,
    sha256,
    sha256Matches: sha256 === input.expectedSha256.toLowerCase(),
    contentLengthMatches,
  };
}
