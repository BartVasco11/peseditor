import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';

import {
  createPresignedGetUrl,
  createPresignedPutUrl,
  deleteBackblazeObject,
  headBackblazeObject,
  verifyBackblazeObject,
  validateBackblazeObjectKey,
} from '../lib/storage/backblaze-b2';

test('creates a SigV4 presigned upload URL with required integrity headers', () => {
  process.env.BACKBLAZE_B2_ENDPOINT = 'https://s3.us-west-004.backblazeb2.com';
  process.env.BACKBLAZE_B2_REGION = 'us-west-004';
  process.env.BACKBLAZE_B2_BUCKET = 'pes-assets-test';
  process.env.BACKBLAZE_B2_KEY_ID = 'test-key-id';
  process.env.BACKBLAZE_B2_APPLICATION_KEY = 'test-application-key';
  process.env.BACKBLAZE_B2_READ_KEY_ID = 'read-only-key-id';
  process.env.BACKBLAZE_B2_READ_APPLICATION_KEY = 'read-only-application-key';

  const sha256 = 'a'.repeat(64);
  const result = createPresignedPutUrl({
    objectKey: `source-assets/2026/glavisted/aa/${sha256}-page-01.jpg`,
    contentType: 'image/jpeg',
    sha256,
  });

  const url = new URL(result.url);
  assert.equal(url.hostname, 's3.us-west-004.backblazeb2.com');
  assert.match(url.pathname, /pes-assets-test\/source-assets\//);
  assert.equal(url.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
  assert.equal(
    url.searchParams.get('X-Amz-SignedHeaders'),
    'content-type;host;x-amz-meta-sha256',
  );
  assert.match(url.searchParams.get('X-Amz-Signature') ?? '', /^[a-f0-9]{64}$/);
  assert.equal(result.requiredHeaders['Content-Type'], 'image/jpeg');
  assert.equal(result.requiredHeaders['x-amz-meta-sha256'], sha256);
  assert.match(
    url.searchParams.get('X-Amz-Credential') ?? '',
    /^test-key-id\//,
  );
  Reflect.deleteProperty(process.env, 'BACKBLAZE_B2_READ_KEY_ID');
  Reflect.deleteProperty(process.env, 'BACKBLAZE_B2_READ_APPLICATION_KEY');
});

test('creates a short-lived signed download URL', () => {
  process.env.BACKBLAZE_B2_ENDPOINT = 'https://s3.us-west-004.backblazeb2.com';
  process.env.BACKBLAZE_B2_REGION = 'us-west-004';
  process.env.BACKBLAZE_B2_BUCKET = 'pes-assets-test';
  process.env.BACKBLAZE_B2_KEY_ID = 'test-key-id';
  process.env.BACKBLAZE_B2_APPLICATION_KEY = 'test-application-key';

  const url = new URL(
    createPresignedGetUrl({
      objectKey: 'source-assets/2026/glavisted/page-01.jpg',
      expiresInSeconds: 600,
    }),
  );

  assert.equal(url.searchParams.get('X-Amz-Expires'), '600');
  assert.equal(url.searchParams.get('X-Amz-SignedHeaders'), 'host');
  assert.match(url.searchParams.get('X-Amz-Signature') ?? '', /^[a-f0-9]{64}$/);
});

test('rejects object keys that could escape the storage prefix', () => {
  assert.throws(() => validateBackblazeObjectKey('../private.txt'));
  assert.throws(() => validateBackblazeObjectKey('/absolute/path'));
  assert.throws(() => validateBackblazeObjectKey('folder\\file.jpg'));
  assert.equal(
    validateBackblazeObjectKey('source-assets/2026/page-01.jpg'),
    'source-assets/2026/page-01.jpg',
  );
});

test('deletes a Backblaze object with a signed S3 request', async () => {
  const originalFetch = globalThis.fetch;
  let requestMethod: string | undefined;
  let authorization: string | null = null;

  globalThis.fetch = (async (_input, init) => {
    requestMethod = init?.method;
    authorization = new Headers(init?.headers).get('authorization');
    return new Response(null, { status: 204 });
  }) as typeof fetch;

  try {
    const deleted = await deleteBackblazeObject(
      'smoke-tests/pes-crud/test.json',
    );
    assert.equal(deleted, true);
    assert.equal(requestMethod, 'DELETE');
    assert.match(authorization ?? '', /^AWS4-HMAC-SHA256 /);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('uses a separate read-only key for presigned downloads and HEAD requests', async () => {
  process.env.BACKBLAZE_B2_ENDPOINT = 'https://s3.us-west-004.backblazeb2.com';
  process.env.BACKBLAZE_B2_REGION = 'us-west-004';
  process.env.BACKBLAZE_B2_BUCKET = 'pes-assets-test';
  process.env.BACKBLAZE_B2_KEY_ID = 'write-key-id';
  process.env.BACKBLAZE_B2_APPLICATION_KEY = 'write-application-key';
  process.env.BACKBLAZE_B2_READ_KEY_ID = 'read-key-id';
  process.env.BACKBLAZE_B2_READ_APPLICATION_KEY = 'read-application-key';

  const url = new URL(
    createPresignedGetUrl({ objectKey: 'source-assets/readback.json' }),
  );
  assert.match(
    url.searchParams.get('X-Amz-Credential') ?? '',
    /^read-key-id\//,
  );

  const originalFetch = globalThis.fetch;
  let authorization: string | null = null;
  globalThis.fetch = (async (_input, init) => {
    authorization = new Headers(init?.headers).get('authorization');
    return new Response(null, {
      status: 200,
      headers: { 'content-length': '12', 'x-amz-meta-sha256': 'a'.repeat(64) },
    });
  }) as typeof fetch;

  try {
    const head = await headBackblazeObject('source-assets/readback.json');
    assert.equal(head?.contentLength, 12);
    assert.equal(head?.sha256, 'a'.repeat(64));
    assert.match(authorization ?? '', /Credential=read-key-id\//);
  } finally {
    globalThis.fetch = originalFetch;
    process.env.BACKBLAZE_B2_READ_KEY_ID = undefined;
    process.env.BACKBLAZE_B2_READ_APPLICATION_KEY = undefined;
  }
});

test('verifies downloaded bytes against the expected SHA-256 with the read key', async () => {
  process.env.BACKBLAZE_B2_ENDPOINT = 'https://s3.us-west-004.backblazeb2.com';
  process.env.BACKBLAZE_B2_REGION = 'us-west-004';
  process.env.BACKBLAZE_B2_BUCKET = 'pes-assets-test';
  process.env.BACKBLAZE_B2_KEY_ID = 'write-key-id';
  process.env.BACKBLAZE_B2_APPLICATION_KEY = 'write-application-key';
  process.env.BACKBLAZE_B2_READ_KEY_ID = 'read-key-id';
  process.env.BACKBLAZE_B2_READ_APPLICATION_KEY = 'read-application-key';

  const payload = Buffer.from('archive payload');
  const expectedSha256 = createHash('sha256').update(payload).digest('hex');
  const originalFetch = globalThis.fetch;
  let requestedUrl = '';
  globalThis.fetch = (async (input) => {
    requestedUrl = String(input);
    return new Response(payload, { status: 200 });
  }) as typeof fetch;

  try {
    const result = await verifyBackblazeObject({
      objectKey: 'source-archives/youtube/archive.jsonl.gz',
      expectedSha256,
      expectedContentLength: payload.byteLength,
    });
    assert.equal(
      new URL(requestedUrl).searchParams
        .get('X-Amz-Credential')
        ?.startsWith('read-key-id/'),
      true,
    );
    assert.equal(result.sha256Matches, true);
    assert.equal(result.contentLengthMatches, true);
  } finally {
    globalThis.fetch = originalFetch;
    process.env.BACKBLAZE_B2_READ_KEY_ID = undefined;
    process.env.BACKBLAZE_B2_READ_APPLICATION_KEY = undefined;
  }
});
