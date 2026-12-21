import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createPresignedGetUrl,
  createPresignedPutUrl,
  deleteBackblazeObject,
  validateBackblazeObjectKey,
} from '../lib/storage/backblaze-b2';

test('creates a SigV4 presigned upload URL with required integrity headers', () => {
  process.env.BACKBLAZE_B2_ENDPOINT =
    'https://s3.us-west-004.backblazeb2.com';
  process.env.BACKBLAZE_B2_REGION = 'us-west-004';
  process.env.BACKBLAZE_B2_BUCKET = 'pes-assets-test';
  process.env.BACKBLAZE_B2_KEY_ID = 'test-key-id';
  process.env.BACKBLAZE_B2_APPLICATION_KEY = 'test-application-key';

  const sha256 = 'a'.repeat(64);
  const result = createPresignedPutUrl({
    objectKey: 'source-assets/2026/glavisted/aa/' + sha256 + '-page-01.jpg',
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
});

test('creates a short-lived signed download URL', () => {
  process.env.BACKBLAZE_B2_ENDPOINT =
    'https://s3.us-west-004.backblazeb2.com';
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
    const deleted = await deleteBackblazeObject('smoke-tests/pes-crud/test.json');
    assert.equal(deleted, true);
    assert.equal(requestMethod, 'DELETE');
    assert.match(authorization ?? '', /^AWS4-HMAC-SHA256 /);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
