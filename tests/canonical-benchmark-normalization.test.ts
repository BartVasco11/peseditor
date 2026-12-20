import assert from 'node:assert/strict';
import test from 'node:test';

import {
  compareCanonicalSnapshots,
  normalizeCanonicalName,
  normalizeCanonicalNationality,
} from '../lib/ingestion/canonical-benchmark-cache';

test('normalizes diacritics without changing player identity', () => {
  assert.equal(
    normalizeCanonicalName('Luis Suárez'),
    normalizeCanonicalName('Luis Suarez'),
  );
});

test('keeps the Luis Suárez Spain and Uruguay identities distinct', () => {
  assert.equal(normalizeCanonicalNationality('ESP'), 'spain');
  assert.equal(normalizeCanonicalNationality('Spain'), 'spain');
  assert.equal(normalizeCanonicalNationality('URU'), 'uruguay');
  assert.equal(normalizeCanonicalNationality('Uruguay'), 'uruguay');
  assert.notEqual(
    normalizeCanonicalNationality('ESP'),
    normalizeCanonicalNationality('URU'),
  );
});

test('normalizes the Cyrillic Brazilian nationality used in the Firecrawl biographies', () => {
  assert.equal(normalizeCanonicalNationality('Бразилия'), 'brazil');
});

test('keeps the Pepe Brazil and Portugal identities distinct', () => {
  assert.equal(normalizeCanonicalNationality('BRA'), 'brazil');
  assert.equal(normalizeCanonicalNationality('Brazil'), 'brazil');
  assert.equal(normalizeCanonicalNationality('POR'), 'portugal');
  assert.equal(normalizeCanonicalNationality('Portugal'), 'portugal');
  assert.notEqual(
    normalizeCanonicalNationality('BRA'),
    normalizeCanonicalNationality('POR'),
  );
});


test('accepts the Weaviate mirror only when player and staff profiles match Supabase', () => {
  const supabase = {
    schemaVersion: 1 as const,
    generatedAt: '2026-12-20T00:00:00Z',
    players: [
      {
        id: 'player-1',
        displayName: 'Luis Suárez',
        nationality: 'Uruguay',
        attributes: { Attack: 90, 'Kicking Power': 88 },
        sourceSha256: null,
      },
    ],
    staff: [
      {
        id: 'staff-1',
        displayName: 'Example Coach',
        nationality: 'Brazil',
        attributes: { ambition: 80, build_up: 75 },
        sourceSha256: null,
      },
    ],
  };
  const weaviate = {
    ...supabase,
    players: [
      {
        ...supabase.players[0],
        displayName: 'Luis Suarez',
        nationality: 'URU',
        attributes: { Attack: 90, 'Shot power': 88 },
      },
    ],
    staff: [
      {
        ...supabase.staff[0],
        nationality: 'BRA',
      },
    ],
  };

  assert.deepEqual(compareCanonicalSnapshots(weaviate, supabase), {
    playerDivergences: 0,
    staffDivergences: 0,
    divergenceCount: 0,
  });
});

test('detects Weaviate divergence and preserves Supabase as the primary benchmark', () => {
  const primary = {
    schemaVersion: 1 as const,
    generatedAt: '2026-12-20T00:00:00Z',
    players: [
      {
        id: 'player-1',
        displayName: 'Pepe',
        nationality: 'Portugal',
        attributes: { Attack: 70, Defence: 90 },
        sourceSha256: null,
      },
    ],
    staff: [],
  };
  const mirror = {
    ...primary,
    players: [
      {
        ...primary.players[0],
        nationality: 'Brazil',
        attributes: { Attack: 71, Defence: 90 },
      },
    ],
  };

  assert.deepEqual(compareCanonicalSnapshots(mirror, primary), {
    playerDivergences: 1,
    staffDivergences: 0,
    divergenceCount: 1,
  });
});
