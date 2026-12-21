import { auth } from '@/app/(auth)/auth';
import { getPESMongoDb } from '@/lib/ingestion/mongodb';
import { findChatFileAssetById } from '@/lib/storage/chat-file-store';
import { createPresignedGetUrl } from '@/lib/storage/backblaze-b2';
import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const session = await auth();

  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const assetId = new URL(request.url).pathname.split('/').filter(Boolean).pop();
  if (!assetId) {
    return NextResponse.json({ error: 'File not found' }, { status: 404 });
  }

  try {
    const db = await getPESMongoDb();
    const asset = await findChatFileAssetById(
      db,
      session.user.id,
      assetId,
    );

    if (!asset) {
      return NextResponse.json({ error: 'File not found' }, { status: 404 });
    }

    const signedUrl = createPresignedGetUrl({
      objectKey: asset.objectKey,
      expiresInSeconds: 900,
    });
    const response = NextResponse.redirect(signedUrl, 302);
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  } catch (error) {
    console.error(
      'Chat attachment retrieval failed.',
      error instanceof Error ? error.message : 'Unknown retrieval error.',
    );
    return NextResponse.json(
      { error: 'Unable to retrieve file.' },
      { status: 503 },
    );
  }
}
