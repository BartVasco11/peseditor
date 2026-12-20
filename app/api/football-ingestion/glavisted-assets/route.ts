import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { NextResponse } from 'next/server';
import {
  createPresignedPutUrl,
  headBackblazeObject,
} from '@/lib/storage/backblaze-b2';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

type AssetManifestRow = {
  asset_id: string;
  local_file: string;
  object_key: string;
  bytes: number;
  sha256: string;
  content_type: string;
  import_approval: string;
};

export async function GET() {
  if (process.env.VERCEL_ENV === 'production') {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }

  try {
    const manifestPath = join(
      process.cwd(),
      'data',
      'ingestion',
      'glavisted_assets',
      'manifest.jsonl',
    );
    const assets = readFileSync(manifestPath, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as AssetManifestRow);

    if (assets.length !== 14) {
      return NextResponse.json(
        { error: 'approved_asset_manifest_invalid', count: assets.length },
        { status: 500 },
      );
    }

    const results: Array<{
      assetId: string;
      objectKey: string;
      bytes: number;
      sha256Verified: boolean;
      status: string;
    }> = [];

    for (const asset of assets) {
      if (asset.import_approval !== 'approved_for_backblaze_object_storage') {
        return NextResponse.json(
          { error: 'asset_not_approved', assetId: asset.asset_id },
          { status: 400 },
        );
      }

      const filePath = join(
        process.cwd(),
        'data',
        'ingestion',
        'glavisted_assets',
        asset.local_file,
      );
      const file = readFileSync(filePath);
      const sha256 = createHash('sha256').update(file).digest('hex');
      if (file.byteLength !== asset.bytes || sha256 !== asset.sha256) {
        return NextResponse.json(
          { error: 'local_asset_integrity_mismatch', assetId: asset.asset_id },
          { status: 409 },
        );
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
        cache: 'no-store',
      });
      if (!put.ok) {
        return NextResponse.json(
          {
            error: 'backblaze_put_failed',
            assetId: asset.asset_id,
            httpStatus: put.status,
            completed: results,
          },
          { status: 502 },
        );
      }

      const head = await headBackblazeObject(objectKey);
      if (
        !head ||
        head.contentLength !== asset.bytes ||
        head.sha256 !== sha256
      ) {
        return NextResponse.json(
          {
            error: 'backblaze_remote_integrity_mismatch',
            assetId: asset.asset_id,
            completed: results,
          },
          { status: 502 },
        );
      }

      results.push({
        assetId: asset.asset_id,
        objectKey,
        bytes: head.contentLength,
        sha256Verified: true,
        status: 'uploaded_and_verified',
      });
    }

    return NextResponse.json(
      {
        bucket: process.env.BACKBLAZE_B2_BUCKET,
        region: process.env.BACKBLAZE_B2_REGION,
        uploaded: results.length,
        bytesTotal: results.reduce((sum, asset) => sum + asset.bytes, 0),
        results,
      },
      { status: 200, headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    return NextResponse.json(
      {
        error: 'backblaze_asset_import_failed',
        message: error instanceof Error ? error.message.slice(0, 300) : 'unknown',
      },
      { status: 503 },
    );
  }
}
