import { Receiver } from '@upstash/qstash';
import { searchFootballVectors } from '@/lib/ai/football-vector';
import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 15;

type QStashSmokeMessage = {
  event?: string;
  requestId?: string;
  query?: string;
};

export async function POST(request: Request) {
  const currentSigningKey = process.env.QSTASH_CURRENT_SIGNING_KEY;
  const nextSigningKey = process.env.QSTASH_NEXT_SIGNING_KEY;
  if (!currentSigningKey || !nextSigningKey) {
    return NextResponse.json(
      { error: 'qstash_signing_keys_not_configured' },
      { status: 503 },
    );
  }

  const signature = request.headers.get('upstash-signature');
  if (!signature)
    return NextResponse.json(
      { error: 'missing_qstash_signature' },
      { status: 401 },
    );

  const body = await request.text();
  const receiver = new Receiver({ currentSigningKey, nextSigningKey });
  try {
    const valid = await receiver.verify({ signature, body, url: request.url });
    if (!valid)
      return NextResponse.json(
        { error: 'invalid_qstash_signature' },
        { status: 401 },
      );
  } catch {
    return NextResponse.json(
      { error: 'invalid_qstash_signature' },
      { status: 401 },
    );
  }

  let message: QStashSmokeMessage;
  try {
    message = JSON.parse(body) as QStashSmokeMessage;
  } catch {
    return NextResponse.json({ error: 'invalid_json' }, { status: 400 });
  }

  if (message.event === 'backblaze-crud-smoke') {
    const localSecret = process.env.PES_LOCAL_INGESTION_SECRET;
    if (!localSecret)
      return NextResponse.json(
        { error: 'backblaze_smoke_secret_not_configured' },
        { status: 503 },
      );
    const smokeUrl = new URL(
      '/api/football-ingestion/backblaze-smoke?run=1',
      request.url,
    );
    const smoke = await fetch(smokeUrl, {
      headers: { Authorization: 'Bearer ' + localSecret },
      cache: 'no-store',
    });
    const result = await smoke
      .json()
      .catch(() => ({ error: 'invalid_backblaze_smoke_response' }));
    return NextResponse.json(
      {
        status: smoke.ok ? 'backblaze_smoke_passed' : 'backblaze_smoke_failed',
        result,
      },
      { status: smoke.ok ? 200 : 503 },
    );
  }

  if (message.event === 'weaviate-hybrid-smoke') {
    const query = (
      message.query ?? 'historical football player attributes PES 2013'
    ).slice(0, 200);
    const results = await searchFootballVectors(query, 5);
    const weaviateMatches = results.filter(
      (item) => item.source === 'weaviate',
    ).length;
    return NextResponse.json({
      status: 'weaviate_hybrid_query_completed',
      query,
      totalMatches: results.length,
      weaviateMatches,
      sources: [...new Set(results.map((item) => item.source))],
    });
  }
  if (message.event !== 'pes-crud-qstash-smoke') {
    return NextResponse.json({ error: 'unsupported_event' }, { status: 400 });
  }

  return NextResponse.json({
    status: 'consumed',
    event: message.event,
    requestId: message.requestId ?? null,
    verified: true,
  });
}
