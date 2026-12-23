import assert from 'node:assert/strict';
import test from 'node:test';

import {
  extractCanonicalPlayerCandidates,
  formatCanonicalPlayerContext,
} from '../lib/ai/canonical-player-lookup';

test('extracts RUSSINHO from a Portuguese player question', () => {
  assert.deepEqual(
    extractCanonicalPlayerCandidates('O jogador RUSSINHO por exemplo?'),
    ['RUSSINHO'],
  );
});

test('extracts a properly-cased multiword historical player name', () => {
  assert.deepEqual(
    extractCanonicalPlayerCandidates(
      'Encontre Zinedine Zidane na base canônica',
    ),
    ['Zinedine Zidane', 'Zinedine', 'Zidane'],
  );
});

test('does not treat PES 2013 attributes as canonical player names', () => {
  assert.deepEqual(
    extractCanonicalPlayerCandidates(
      'Qual é a função do atributo Ball Control no PES 2013?',
    ),
    [],
  );
});

test('ignores common sentence-opening verbs in attribute-only questions', () => {
  assert.deepEqual(
    extractCanonicalPlayerCandidates(
      'Explique brevemente o atributo Ball Control no PES 2013.',
    ),
    [],
  );
  assert.deepEqual(
    extractCanonicalPlayerCandidates(
      'Como esse atributo influencia o primeiro toque e a recepcao da bola?',
    ),
    [],
  );
});
test('keeps the player name when a question also mentions a PES attribute', () => {
  assert.deepEqual(
    extractCanonicalPlayerCandidates(
      'Qual é o Ball Control de Pelé no PES 2013?',
    ),
    ['Pelé'],
  );
});
test('canonical context explicitly prioritizes public.pes over the mirror', () => {
  const context = formatCanonicalPlayerContext({
    status: 'matched',
    matches: [{ id: 54739, Name: 'RUSSINHO', Nationality: 'Brazil' }],
  });
  assert.match(context, /public\.pes/);
  assert.match(context, /public\.players/);
  assert.match(context, /read-only compatibility mirror/);
  assert.match(context, /RUSSINHO/);
});

test('unavailable lookup is not represented as an absent player', () => {
  const context = formatCanonicalPlayerContext({
    status: 'unavailable',
    matches: [],
  });
  assert.match(context, /Do not claim that a player is absent/);
});

test('queries only canonical public.pes and returns the exact RUSSINHO row', async () => {
  const previousUrl = process.env.SUPABASE_URL;
  const previousKey = process.env.SUPABASE_PUBLISHABLE_KEY;
  const previousFetch = globalThis.fetch;
  process.env.SUPABASE_URL = 'https://example.supabase.co';
  process.env.SUPABASE_PUBLISHABLE_KEY = 'test-publishable-key';
  let requestedUrl = '';
  let requestedHeaders: HeadersInit | undefined;
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    requestedUrl = String(input);
    requestedHeaders = init?.headers;
    return new Response(
      JSON.stringify([
        {
          id: 54739,
          Name: 'RUSSINHO',
          Nationality: 'Brazil',
          Teams: 'VASCO DA GAMA (ID. 136)',
          'Reg. Pos.': 'SS',
        },
      ]),
      {
        status: 200,
        headers: { 'content-type': 'application/json' },
      },
    );
  }) as typeof fetch;
  try {
    const { searchCanonicalPlayers } = await import(
      '../lib/ai/canonical-player-lookup'
    );
    const result = await searchCanonicalPlayers(
      'O jogador RUSSINHO por exemplo?',
    );
    assert.equal(result.status, 'matched');
    assert.equal(result.matches[0]?.Name, 'RUSSINHO');
    assert.equal(result.matches[0]?.Nationality, 'Brazil');
    assert.ok(requestedUrl.includes('/rest/v1/pes?'));
    assert.match(requestedUrl, /or=/);
    assert.match(requestedUrl, /Name\+on\+Shirt/);
    assert.equal(new Headers(requestedHeaders).has('authorization'), false);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousUrl === undefined)
      Reflect.deleteProperty(process.env, 'SUPABASE_URL');
    else process.env.SUPABASE_URL = previousUrl;
    if (previousKey === undefined)
      Reflect.deleteProperty(process.env, 'SUPABASE_PUBLISHABLE_KEY');
    else process.env.SUPABASE_PUBLISHABLE_KEY = previousKey;
  }
});
