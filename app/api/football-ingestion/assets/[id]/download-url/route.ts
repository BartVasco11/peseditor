import { auth } from '@/app/(auth)/auth';
import { getPESMongoDb } from '@/lib/ingestion/mongodb';
import { findVisualAssetById } from '@/lib/ingestion/visual-asset-store';
import { createPresignedGetUrl } from '@/lib/storage/backblaze-b2';
import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const session = await auth();

  if (!session?.user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  if (process.env.FOOTBALL_INGESTION_ENABLED !== 'true') {
    return NextResponse.json(
      { error: 'Football asset access is disabled in this environment.' },
      { status: 503 },
    );
  }

  const assetId = new URL(request.url).pathname
    .split('/')
    .filter(Boolean)
    .at(-2);

  if (!assetId) {
    return NextResponse.json({ error: 'Asset not found.' }, { status: 404 });
  }

  try {
    const db = await getPESMongoDb();
    const asset = await findVisualAssetById(db, assetId);

    if (!asset) {
      return NextResponse.json({ error: 'Asset not found.' }, { status: 404 });
    }

    const downloadUrl = createPresignedGetUrl({
      objectKey: asset.objectKey,
      expiresInSeconds: 900,
    });

    return NextResponse.json({
      downloadUrl,
      expiresInSeconds: 900,
      asset: {
        id: String(asset._id),
        fileName: asset.fileName,
        contentType: asset.contentType,
        sizeBytes: asset.sizeBytes,
        sha256: asset.sha256,
        sourceProvider: asset.sourceProvider,
        sourceKind: asset.sourceKind,
        assetType: asset.assetType,
        corpus: asset.corpus ?? null,
        title: asset.title ?? null,
        width: asset.width ?? null,
        height: asset.height ?? null,
      },
    });
  } catch (error) {
    console.error(
      'Visual asset download URL creation failed.',
      error instanceof Error ? error.message : 'Unknown asset retrieval error.',
    );
    return NextResponse.json(
      { error: 'Unable to create asset download URL.' },
      { status: 503 },
    );
  }
}
