import { NextResponse } from 'next/server';

import { getPESMongoDb } from '@/lib/ingestion/mongodb';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type RouteContext = {
  params: Promise<{ fileId: string; chunkIndex: string }>;
};

export async function GET(_request: Request, context: RouteContext) {
  if (process.env.VERCEL_ENV === 'production') {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }
  if (!process.env.PES_LOCAL_INGESTION_SECRET) {
    return NextResponse.json(
      { error: 'local_ingestion_secret_not_configured' },
      { status: 503 },
    );
  }

  const { fileId, chunkIndex } = await context.params;
  const index = Number(chunkIndex);
  if (!/^[a-f0-9]{24}$/i.test(fileId) || !Number.isInteger(index) || index < 1) {
    return NextResponse.json({ error: 'invalid_source_reference' }, { status: 400 });
  }

  try {
    const db = await getPESMongoDb();
    const source = await db.collection('football_document_ingestion').findOne({
      'rawRecord.fileId': fileId,
      'rawRecord.chunkIndex': index,
      sourceKind: {
        $in: ['local_pdf', 'local_docx', 'local_text', 'local_spreadsheet'],
      },
    });

    if (!source || typeof source.content !== 'string') {
      return NextResponse.json({ error: 'source_not_found' }, { status: 404 });
    }

    return new Response(source.content, {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'private, no-cache, no-store, max-age=0',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    return NextResponse.json(
      {
        error: 'local_source_read_failed',
        message: error instanceof Error ? error.message.slice(0, 300) : 'unknown',
      },
      { status: 503 },
    );
  }
}
