import { createHash } from 'node:crypto';

import {
  createPresignedPutUrl,
  headBackblazeObject,
} from '../lib/storage/backblaze-b2';

async function main() {
  const bucket = process.env.BACKBLAZE_B2_BUCKET;
  const region = process.env.BACKBLAZE_B2_REGION;
  const endpoint = process.env.BACKBLAZE_B2_ENDPOINT;

  for (const key of [
    'BACKBLAZE_B2_KEY_ID',
    'BACKBLAZE_B2_APPLICATION_KEY',
    'BACKBLAZE_B2_BUCKET',
    'BACKBLAZE_B2_REGION',
    'BACKBLAZE_B2_ENDPOINT',
  ]) {
    if (!process.env[key]) {
      throw new Error('backblaze_environment_missing:' + key);
    }
  }

  const body = Buffer.from(
    'PES CRUD Backblaze B2 live smoke test; temporary object.',
  );
  const sha256 = createHash('sha256').update(body).digest('hex');
  const objectKey =
    'pes-cerebro/healthchecks/' + Date.now() + '-' + sha256 + '.txt';
  const signed = createPresignedPutUrl({
    objectKey,
    contentType: 'text/plain',
    sha256,
    expiresInSeconds: 300,
  });

  const put = await fetch(signed.url, {
    method: 'PUT',
    headers: signed.requiredHeaders,
    body,
  });
  if (!put.ok) throw new Error('s3_put_failed_' + put.status);

  const head = await headBackblazeObject(objectKey);
  if (!head) throw new Error('s3_head_missing_object');
  if (
    head.contentLength !== body.byteLength ||
    head.contentType !== 'text/plain' ||
    head.sha256 !== sha256
  ) {
    throw new Error('s3_head_integrity_mismatch');
  }

  console.log(
    JSON.stringify({
      authenticated: true,
      s3Put: put.status,
      s3HeadVerified: true,
      contentLength: head.contentLength,
      sha256Verified: head.sha256 === sha256,
      temporaryObjectRetained: true,
      objectKey,
      endpoint,
      bucket,
      region,
    }),
  );
}

main().catch((error) => {
  console.error(
    error instanceof Error ? error.message : 'backblaze_smoke_failed',
  );
  process.exitCode = 1;
});
