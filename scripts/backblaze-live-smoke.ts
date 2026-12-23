import { createHash } from 'node:crypto';

import {
  createPresignedPutUrl,
  deleteBackblazeObject,
  headBackblazeObject,
  verifyBackblazeObject,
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
    if (!process.env[key])
      throw new Error('backblaze_environment_missing:' + key);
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
  let uploaded = false;
  let putStatus = 0;
  let headVerified = false;
  let downloadVerified = false;
  let deletionVerified = false;

  try {
    const put = await fetch(signed.url, {
      method: 'PUT',
      headers: signed.requiredHeaders,
      body,
    });
    putStatus = put.status;
    if (!put.ok) throw new Error('s3_put_failed_' + put.status);
    uploaded = true;

    const head = await headBackblazeObject(objectKey);
    if (!head) throw new Error('s3_head_missing_object');
    headVerified =
      head.contentLength === body.byteLength &&
      head.contentType === 'text/plain' &&
      head.sha256 === sha256;
    if (!headVerified) throw new Error('s3_head_integrity_mismatch');

    const download = await verifyBackblazeObject({
      objectKey,
      expectedSha256: sha256,
      expectedContentLength: body.byteLength,
    });
    downloadVerified =
      download.sha256Matches && download.contentLengthMatches === true;
    if (!downloadVerified) throw new Error('s3_download_integrity_mismatch');
  } finally {
    if (uploaded) {
      const deleted = await deleteBackblazeObject(objectKey);
      const remaining = await headBackblazeObject(objectKey);
      deletionVerified = deleted && remaining === null;
      if (!deletionVerified) throw new Error('s3_delete_verification_failed');
    }
  }

  console.log(
    JSON.stringify({
      authenticated: true,
      s3Put: putStatus,
      s3HeadVerified: headVerified,
      s3DownloadVerified: downloadVerified,
      deletionVerified,
      temporaryObjectRetained: false,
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
