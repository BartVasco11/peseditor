import { Receiver } from '@upstash/qstash';
import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 15;

type QStashSmokeMessage = { event?: string; requestId?: string };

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
