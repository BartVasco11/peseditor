import { auth } from '@/app/(auth)/auth';
import {
  FootballDocumentValidationError,
  normalizeFootballDocument,
  type NormalizedFootballDocument,
} from '@/lib/ingestion/football-document';
import { indexFootballDocumentVectors } from '@/lib/ai/football-vector';
import { persistFootballDocument } from '@/lib/ingestion/mongodb';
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
    return NextResponse.json(
      { error: 'Request body exceeds 300 KB.' },
      { status: 413 },
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json(
      { error: 'Request body must be valid JSON.' },
      { status: 400 },
    );
  }

  let document: NormalizedFootballDocument;
  try {
    document = normalizeFootballDocument(payload);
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
    return NextResponse.json(
      { error: 'Unable to validate football document.' },
      { status: 500 },
    );
  }

  try {
    const result = await persistFootballDocument(document);
    let vectorIndex: {
      indexed: boolean;
      reason: string | null;
      chunks: number;
    } = {
      indexed: false,
      reason: 'indexing_not_attempted',
      chunks: 0,
    };

    try {
      if (
        document.corpus === 'football_general' ||
        document.corpus === 'football_knowledge' ||
        document.corpus === 'football_games'
      ) {
        vectorIndex = await indexFootballDocumentVectors({
          ...document,
          corpus: document.corpus as
            | 'football_general'
            | 'football_knowledge'
            | 'football_games',
        });
      } else {
        vectorIndex = {
          indexed: false,
          reason: 'domain_pipeline_pending',
          chunks: 0,
        };
      }
    } catch (indexError) {
      console.error(
        'Football document vector indexing failed.',
        indexError instanceof Error
          ? indexError.message
          : 'Unknown vector indexing error.',
      );
      vectorIndex = {
        indexed: false,
        reason: 'vector_provider_error',
        chunks: 0,
      };
    }

    return NextResponse.json(
      {
        status: result.inserted ? 'persisted' : 'duplicate',
        persisted: true,
        inserted: result.inserted,
        duplicate: result.duplicate,
        documentId: result.documentId,
        contentHash: result.contentHash,
        vectorIndex,
      },
      { status: result.inserted ? 201 : 200 },
    );
  } catch (error) {
    // Do not log connection strings, credentials, or submitted source content.
    console.error(
      'Football document persistence failed.',
      error instanceof Error ? error.message : 'Unknown persistence error.',
    );
    return NextResponse.json(
      { error: 'Unable to persist football document in MongoDB.' },
      { status: 503 },
    );
  }
}
