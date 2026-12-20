import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FootballDocumentValidationError,
  normalizeFootballDocument,
} from '../lib/ingestion/football-document';

const validInput = {
  sourceUrl: 'https://example.org/history/player?utm_source=test#section',
  sourceProvider: 'firecrawl',
  title: 'Historical player profile',
  content: 'First paragraph.\r\nSecond paragraph.',
  language: 'PT-BR',
  corpus: 'football_general',
  sourceKind: 'historical_player_profile',
  collectedAt: '2026-12-09T10:00:00-03:00',
  historicalReferenceDate: '1972-06-01',
  referencePeriodStart: '1971-01-01',
  referencePeriodEnd: '1973-12-31',
};

test('normalizes provenance and creates a deterministic content hash', () => {
  const first = normalizeFootballDocument(validInput);
  const second = normalizeFootballDocument(validInput);

  assert.equal(first.documentId, second.documentId);
  assert.equal(first.contentHash.length, 64);
  assert.equal(first.language, 'pt-br');
  assert.equal(
    first.sourceUrl,
    'https://example.org/history/player?utm_source=test',
  );
  assert.equal(first.content, 'First paragraph.\nSecond paragraph.');
  assert.equal(first.reliability, 'low');
  assert.equal(first.verificationStatus, 'unverified_source_content');
  assert.equal(first.referencePeriodStart, '1971-01-01');
});

test('accepts every configured football corpus', () => {
  const corpora = [
    'football_general',
    'football_knowledge',
    'football_games',
    'football_players',
    'football_staff',
    'football_clubs',
    'football_national_teams',
    'football_organizations',
    'football_competitions',
  ];

  for (const corpus of corpora) {
    assert.equal(
      normalizeFootballDocument({ ...validInput, corpus }).corpus,
      corpus,
    );
  }
});

test('rejects local and loopback source URLs', () => {
  assert.throws(
    () =>
      normalizeFootballDocument({
        ...validInput,
        sourceUrl: 'http://127.0.0.1/admin',
      }),
    FootballDocumentValidationError,
  );
  assert.throws(
    () =>
      normalizeFootballDocument({
        ...validInput,
        sourceUrl: 'http://metadata.google.internal/',
      }),
    FootballDocumentValidationError,
  );
});

test('rejects unsupported URL protocols', () => {
  assert.throws(
    () =>
      normalizeFootballDocument({
        ...validInput,
        sourceUrl: 'file:///etc/passwd',
      }),
    FootballDocumentValidationError,
  );
});

test('rejects an inverted historical reference period', () => {
  assert.throws(
    () =>
      normalizeFootballDocument({
        ...validInput,
        referencePeriodStart: '1974-01-01',
        referencePeriodEnd: '1971-01-01',
      }),
    FootballDocumentValidationError,
  );
});

test('rejects invalid or oversized document payloads', () => {
  assert.throws(
    () => normalizeFootballDocument({ ...validInput, content: '   ' }),
    FootballDocumentValidationError,
  );
  assert.throws(
    () =>
      normalizeFootballDocument({
        ...validInput,
        content: 'x'.repeat(250_001),
      }),
    FootballDocumentValidationError,
  );
});

test('blocks canonical player roster exports from the document pipeline', () => {
  const sourceNamedLikeCanonicalExport = {
    ...validInput,
    sourceUrl: 'https://example.org/base-de-dados-da-tabela-1.txt',
  };
  assert.throws(
    () => normalizeFootballDocument(sourceNamedLikeCanonicalExport),
    /Canonical player roster exports/,
  );

  const rosterRow = [
    '123456',
    'Historical Player',
    ...Array(28).fill('82'),
  ].join(';');
  assert.throws(
    () =>
      normalizeFootballDocument({
        ...validInput,
        content: `Player export header\n${rosterRow}\nEnd of export`,
      }),
    /Canonical player attribute rows/,
  );
});
