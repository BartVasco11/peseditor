import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  createPresignedPutUrl,
  headBackblazeObject,
} from '../lib/storage/backblaze-b2';

async function main() {
  for (const key of [
    'BACKBLAZE_B2_KEY_ID',
    'BACKBLAZE_B2_APPLICATION_KEY',
    'BACKBLAZE_B2_BUCKET',
    'BACKBLAZE_B2_REGION',
    'BACKBLAZE_B2_ENDPOINT',
  ]) {
    if (!process.env[key]) throw new Error('backblaze_environment_missing:' + key);
  }

  const staging = 'D:\\Bart\\Programas Gerais\\IAs\\ChatGPT\\Cerebro_Futebolistico\\Staging';
  const manifest = readFileSync(join(staging, 'glavisted_visual_assets_backblaze_import_manifest_20261220.jsonl'), 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as {
      asset_id: string;
      local_file: string;
      object_key: string;
      bytes: number;
      sha256: string;
      content_type: string;
      import_approval: string;
    });

  const results: Array<{ assetId: string; objectKey: string; status: string; bytes: number; sha256Verified: boolean }> = [];
  for (const asset of manifest) {
    if (asset.import_approval !== 'approved_for_backblaze_object_storage') {
      throw new Error('asset_not_approved_for_storage:' + asset.asset_id);
    }
    const file = readFileSync(join(staging, 'visual_assets_glavisted_20261220', asset.local_file));
    const sha256 = createHash('sha256').update(file).digest('hex');
    if (file.byteLength !== asset.bytes || sha256 !== asset.sha256) {
      throw new Error('local_asset_manifest_mismatch:' + asset.asset_id);
    }

    const objectKey =
      'pes-cerebro/' + asset.object_key.replace(/^pes-cerebro\//, '');
    const signed = createPresignedPutUrl({
      objectKey,
      contentType: asset.content_type,
      sha256,
      expiresInSeconds: 900,
    });
    const put = await fetch(signed.url, {
      method: 'PUT',
      headers: signed.requiredHeaders,
      body: file,
    });
    if (!put.ok) throw new Error('asset_upload_failed:' + asset.asset_id + ':' + put.status);

    const head = await headBackblazeObject(objectKey);
    if (!head || head.contentLength !== asset.bytes || head.sha256 !== sha256) {
      throw new Error('asset_remote_integrity_mismatch:' + asset.asset_id);
    }
    results.push({
      assetId: asset.asset_id,
      objectKey,
      status: 'uploaded_and_verified',
      bytes: head.contentLength,
      sha256Verified: true,
    });
  }

  console.log(JSON.stringify({
    bucket: 'BackblazePES',
    region: 'us-east-005',
    uploaded: results.length,
    bytesTotal: results.reduce((sum, item) => sum + item.bytes, 0),
    results,
  }));
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'glavisted_b2_upload_failed');
  process.exitCode = 1;
});
