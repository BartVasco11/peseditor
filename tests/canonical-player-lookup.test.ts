import assert from 'node:assert/strict';
import test from 'node:test';

import {
  extractCanonicalPlayerCandidates,
  formatCanonicalPlayerContext,
  searchCanonicalPlayers,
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
test('does not treat position, attribute, or historical-context questions as player names', () => {
  assert.deepEqual(
    extractCanonicalPlayerCandidates(
      'O que significa SS e em que difere de CF?',
    ),
    [],
  );
  assert.deepEqual(
    extractCanonicalPlayerCandidates(
      'Quais atributos sao mais importantes para um lateral ofensivo e por que?',
    ),
    [],
  );
  assert.deepEqual(
    extractCanonicalPlayerCandidates(
      'Como o equalizador historico influencia jogadores de epocas antigas?',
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

test('prefers exact canonical name over unrelated substring and jersey matches', async () => {
  const oldUrl = process.env.SUPABASE_URL;
  const oldKey = process.env.SUPABASE_PUBLISHABLE_KEY;
  const oldFetch = globalThis.fetch;
  process.env.SUPABASE_URL = 'https://example.supabase.co';
  process.env.SUPABASE_PUBLISHABLE_KEY = 'test-publishable-key';
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify([
        { id: 4376, Name: 'PELLISSIER', 'Name on Shirt': 'PELLISSIER' },
        { id: 7781, Name: 'YOHANN PELÉ', 'Name on Shirt': 'PELE' },
        { id: 37535, Name: 'ABEDI PELÉ', 'Name on Shirt': 'ABEDI PELE' },
        {
          id: 42898,
          Name: 'PELÉ',
          'Name on Shirt': 'PELE',
          Nationality: 'Brazil',
        },
      ]),
      { status: 200 },
    )) as typeof fetch;
  try {
    const { searchCanonicalPlayers } = await import(
      '../lib/ai/canonical-player-lookup'
    );
    const result = await searchCanonicalPlayers(
      'What were the main technical traits of Pele at his peak?',
    );
    assert.equal(result.status, 'matched');
    assert.equal(result.matches.length, 1);
    assert.equal(result.matches[0]?.id, 42898);
    assert.equal(result.matches[0]?.Name, 'PELÉ');
  } finally {
    globalThis.fetch = oldFetch;
    if (oldUrl === undefined)
      Reflect.deleteProperty(process.env, 'SUPABASE_URL');
    else process.env.SUPABASE_URL = oldUrl;
    if (oldKey === undefined)
      Reflect.deleteProperty(process.env, 'SUPABASE_PUBLISHABLE_KEY');
    else process.env.SUPABASE_PUBLISHABLE_KEY = oldKey;
  }
});
test('compacts canonical rows while preserving attributes and active card IDs', () => {
  const context = formatCanonicalPlayerContext({
    status: 'matched',
    matches: [
      {
        id: 42898,
        Name: 'PELÉ',
        Attack: 99,
        'P03 Trickster': '1',
        'P04 Darting Run': 1,
        'P05 Mazing Run': '0',
        wiki_en_url: 'https://example.invalid/wiki',
      },
    ],
  });
  assert.match(context, /"Attack":99/);
  assert.match(context, /"ActiveCards":\["P03","P04"\]/);
  assert.doesNotMatch(context, /P03 Trickster/);
  assert.doesNotMatch(context, /wiki_en_url/);
  assert.match(context, /cards not listed are inactive/);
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

async function assertKnownAliasResolves(
  input: string,
  id: number,
  name: string,
) {
  const previousFetch = globalThis.fetch;
  const previousUrl = process.env.SUPABASE_URL;
  const previousKey = process.env.SUPABASE_PUBLISHABLE_KEY;
  const requestedIds: string[] = [];
  process.env.SUPABASE_URL = 'https://example.supabase.co';
  process.env.SUPABASE_PUBLISHABLE_KEY = 'test-publishable-key';
  globalThis.fetch = (async (request) => {
    const url = new URL(String(request));
    requestedIds.push(url.searchParams.get('id') ?? '');
    return new Response(
      JSON.stringify([
        { id, Name: name, Nationality: id === 55263 ? 'Mexico' : 'Georgia' },
      ]),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }) as typeof fetch;

  try {
    const result = await searchCanonicalPlayers(input);
    assert.equal(result.status, 'matched');
    assert.equal(result.matches.length, 1);
    assert.equal(Number(result.matches[0]?.id), id);
    assert.equal(requestedIds[0], `eq.${id}`);
  } finally {
    globalThis.fetch = previousFetch;
    if (previousUrl === undefined)
      Reflect.deleteProperty(process.env, 'SUPABASE_URL');
    else process.env.SUPABASE_URL = previousUrl;
    if (previousKey === undefined)
      Reflect.deleteProperty(process.env, 'SUPABASE_PUBLISHABLE_KEY');
    else process.env.SUPABASE_PUBLISHABLE_KEY = previousKey;
  }
}

test('resolves Kakhaber and Kakha Kaladze to canonical public.pes id 44538', async () => {
  await assertKnownAliasResolves('Recrie Kakhaber Kaladze', 44538, 'KALADZE');
  await assertKnownAliasResolves('Ficha de Kakha Kaladze', 44538, 'KALADZE');
});

test('resolves Leonardo Cuéllar to canonical public.pes id 55263', async () => {
  await assertKnownAliasResolves(
    'Recrie Leonardo Cuéllar',
    55263,
    'L. CUÉLLAR',
  );
  await assertKnownAliasResolves(
    'Ficha de Leonardo Cuellar',
    55263,
    'L. CUÉLLAR',
  );
});
