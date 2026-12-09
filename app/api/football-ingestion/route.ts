import { auth } from '@/app/(auth)/auth';
import {
  FootballDocumentValidationError,
  normalizeFootballDocument,
} from '@/lib/ingestion/football-document';
import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const MAX_REQUEST_BYTES = 300_000;

export async function POST(request: Request) {
  const session = await auth();

  if (!session?.user || session.user.type !== 'regular') {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  if (process.env.FOOTBALL_INGESTION_ENABLED !== 'true') {
    return NextResponse.json(
      { error: 'Football document ingestion is disabled in this environment.' },
      { status: 503 },
    );
  }

  const rawBody = await request.text();
  if (new TextEncoder().encode(rawBody).byteLength > MAX_REQUEST_BYTES) {
    return NextResponse.json({ error: 'Request body exceeds 300 KB.' }, { status: 413 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'Request body must be valid JSON.' }, { status: 400 });
  }

  try {
    const document = normalizeFootballDocument(payload);

    // Deliberately review-only: this endpoint validates and normalizes source material.
    // Persistent MongoDB writes are not enabled until the dedicated store adapter is configured.
    return NextResponse.json(
      {
        status: 'validated_pending_storage',
        persisted: false,
        document,
      },
      { status: 202 },
    );
  } catch (error) {
    if (error instanceof FootballDocumentValidationError) {
      return NextResponse.json(
        {
          error: error.message,
          issues: error.issues?.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        },
        { status: 400 },
      );
    }

    console.error('Football document ingestion validation failed.');
    return NextResponse.json({ error: 'Unable to validate football document.' }, { status: 500 });
  }
}
