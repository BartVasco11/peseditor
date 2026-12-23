import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import { searchCanonicalPlayers } from '../lib/ai/canonical-player-lookup';

const oldUrl = process.env.SUPABASE_URL;
const oldKey = process.env.SUPABASE_PUBLISHABLE_KEY;
const oldFetch = globalThis.fetch;
process.env.SUPABASE_URL = 'https://example.supabase.co';
process.env.SUPABASE_PUBLISHABLE_KEY = 'test-publishable-key';
after(() => {
  globalThis.fetch = oldFetch;
  if (oldUrl === undefined) Reflect.deleteProperty(process.env, 'SUPABASE_URL');
  else process.env.SUPABASE_URL = oldUrl;
  if (oldKey === undefined)
    Reflect.deleteProperty(process.env, 'SUPABASE_PUBLISHABLE_KEY');
  else process.env.SUPABASE_PUBLISHABLE_KEY = oldKey;
});

test('resolves a canonical player by explicit ID', async () => {
  let url = '';
  globalThis.fetch = (async (input: string | URL | Request) => {
    url = String(input);
    return new Response(JSON.stringify([{ id: 54739, Name: 'RUSSINHO' }]), {
      status: 200,
    });
  }) as typeof fetch;
  const result = await searchCanonicalPlayers('ID 54739');
  assert.equal(result.status, 'matched');
  assert.equal(result.matches[0]?.id, 54739);
  assert.match(url, /id=eq\.54739/);
});

test('does not report not_found when one candidate query fails', async () => {
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return calls === 1
      ? new Response('temporary error', { status: 503 })
      : new Response('[]', { status: 200 });
  }) as typeof fetch;
  const result = await searchCanonicalPlayers('O jogador Zinedine Zidane');
  assert.equal(calls, 2);
  assert.equal(result.status, 'unavailable');
});

test('does not interpret a four-digit year as a player database ID', async () => {
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response('[]', { status: 200 });
  }) as typeof fetch;
  await searchCanonicalPlayers('Quem ganhou a Copa do Mundo de 1998?');
  assert.ok(urls.length > 0);
  assert.ok(urls.every((url) => !url.includes('id=eq.1998')));
});
