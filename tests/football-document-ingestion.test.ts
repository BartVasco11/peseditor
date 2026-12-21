import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FootballDocumentValidationError,
  normalizeFootballDocument,
} from '../lib/ingestion/football-document';

const validInput = {
  sourceUrl: 'https://example.org/history/player?utm_source=test#section',
  sourceProvider: 'manual',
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
  assert.equal(
    first.contentHash,
    '8a2e2c4a4b40a6c292b53a018e10463ca1a103e06903ee0cf271584e631241a3',
  );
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
    'football_language',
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

test('validates structured player and staff entity records against their corpora', () => {
  const player = normalizeFootballDocument({
    ...validInput,
    corpus: 'football_players',
    entityRecord: {
      entityType: 'player',
      displayName: 'Historical Player',
      sourcePlayerId: 'pes2013-player-001',
      sourceGame: 'PES 2013 PC',
      versionLabel: 'PES 2013',
      nationality: 'Brazil',
      positions: ['SS', 'AMF'],
      attributes: { Attack: 86, Defence: 42 },
      cards: { P01: true, S01: true },
    },
  });

  assert.equal(player.entityRecord?.entityType, 'player');
  assert.equal(player.entityRecord?.displayName, 'Historical Player');
  assert.notEqual(
    player.contentHash,
    normalizeFootballDocument(validInput).contentHash,
  );

  const staff = normalizeFootballDocument({
    ...validInput,
    corpus: 'football_staff',
    entityRecord: {
      entityType: 'staff',
      displayName: 'Historical Coach',
      sourceRole: 'Manager',
      sourceTeam: 'Example FC',
      versionLabel: 'Season 1972',
      attributes: { tacticalKnowledge: 92 },
    },
  });

  assert.equal(staff.entityRecord?.entityType, 'staff');
  assert.throws(
    () =>
      normalizeFootballDocument({
        ...validInput,
        corpus: 'football_general',
        entityRecord: {
          entityType: 'player',
          displayName: 'Wrong Corpus Player',
          sourcePlayerId: 'wrong-001',
          sourceGame: 'PES 2013 PC',
          versionLabel: 'PES 2013',
        },
      }),
    (error: unknown) =>
      error instanceof FootballDocumentValidationError &&
      error.issues?.some((issue) =>
        issue.message.includes('football_players corpus'),
      ),
  );
});

test('requires curation approval before staged source ingestion', () => {
  const baseline = normalizeFootballDocument(validInput);

  assert.throws(
    () =>
      normalizeFootballDocument({
        ...validInput,
        sourceProvider: 'firecrawl',
      }),
    (error: unknown) =>
      error instanceof FootballDocumentValidationError &&
      error.issues?.some((issue) =>
        issue.message.includes('Automated captures require'),
      ),
  );

  assert.throws(
    () =>
      normalizeFootballDocument({
        ...validInput,
        curation: {
          reviewStatus: 'pending_review',
          queueStatus: 'captured_full_page_pending_curatorial_validation',
        },
      }),
    (error: unknown) =>
      error instanceof FootballDocumentValidationError &&
      error.issues?.some((issue) =>
        issue.message.includes('approved for ingestion'),
      ),
  );

  const approved = normalizeFootballDocument({
    ...validInput,
    curation: {
      reviewStatus: 'approved_for_ingestion',
      queueStatus: 'captured_full_page_curatorial_validated',
      suggestedRoute: 'Qdrant_position_knowledge',
      sourceDocument: 'Dados.docx',
      sourceParagraphs: [12, 13],
      sourceTiers: ['primary_source'],
      captureMethod: 'parallel_browser_capture',
      captureCompleteness: 'full_page',
      curatorialUse: 'Historical tactical reference',
      reviewFlags: [],
    },
  });

  assert.equal(approved.curation?.reviewStatus, 'approved_for_ingestion');
  assert.deepEqual(approved.curation?.sourceTiers, ['primary_source']);
  assert.equal(approved.curation?.captureCompleteness, 'full_page');
  assert.equal(approved.contentHash, baseline.contentHash);

  assert.throws(
    () =>
      normalizeFootballDocument({
        ...validInput,
        curation: {
          reviewStatus: 'approved_for_ingestion',
          suggestedRoute: 'DO_NOT_CRAWL_or_duplicate_canonical_data',
        },
      }),
    (error: unknown) =>
      error instanceof FootballDocumentValidationError &&
      error.issues?.some((issue) =>
        issue.message.includes('excluded staging items'),
      ),
  );
});

test('accepts Exa and Parallel captures only with approved curation metadata', () => {
  for (const sourceProvider of ['exa', 'parallel'] as const) {
    const document = normalizeFootballDocument({
      ...validInput,
      sourceProvider,
      curation: {
        reviewStatus: 'approved_for_ingestion',
        queueStatus: 'captured_full_page_curatorial_validated',
        captureMethod: sourceProvider,
        captureCompleteness: 'full_page',
      },
    });
    assert.equal(document.sourceProvider, sourceProvider);
    assert.equal(document.curation?.reviewStatus, 'approved_for_ingestion');
  }
});

test('accepts versioned PES editorial player profiles in the football_games corpus', () => {
  const document = normalizeFootballDocument({
    ...validInput,
    sourceProvider: 'parallel',
    corpus: 'football_games',
    sourceKind: 'pes_editorial_player_profile',
    curation: { reviewStatus: 'approved_for_ingestion' },
    entityRecord: {
      entityType: 'player',
      displayName: 'Dino Zoff',
      sourcePlayerId: 'pesstats-e-frain:dino-zoff.html',
      canonicalPlayerId: '32764',
      sourceGame: 'PES (edition ambiguous)',
      versionLabel: 'PES-era editorial profile — Dino Zoff',
      attributes: {},
      cards: {},
      rawRecord: {
        canonicalDisplayName: 'DINO ZOFF',
        canonicalNationality: 'Italy',
      },
    },
  });

  assert.equal(document.corpus, 'football_games');
  assert.equal(document.entityRecord?.entityType, 'player');
});

test('rejects player entity records in unrelated corpora', () => {
  assert.throws(
    () =>
      normalizeFootballDocument({
        ...validInput,
        corpus: 'football_general',
        sourceKind: 'historical_player_profile',
        entityRecord: {
          entityType: 'player',
          displayName: 'Dino Zoff',
          sourcePlayerId: 'source:dino-zoff',
          sourceGame: 'PES (edition ambiguous)',
          versionLabel: 'Editorial profile',
          attributes: {},
          cards: {},
        },
      }),
    FootballDocumentValidationError,
  );
});

test('accepts TubeAlfred and YouTube caption transcript providers with approved curation', () => {
  for (const sourceProvider of ['tubealfred', 'youtube_transcript_api'] as const) {
    const document = normalizeFootballDocument({
      ...validInput,
      sourceProvider,
      corpus: 'football_language',
      sourceKind: 'youtube_video_transcript',
      curation: {
        reviewStatus: 'approved_for_ingestion',
        verificationStatus: 'unverified_source_content',
        reliability: 'low',
        sourceTiers: ['primary_video_caption'],
        captureMethod: 'YouTube public caption track',
        captureCompleteness: 'caption_track_available_not_independently_verified',
        reviewFlags: ['not_fact_checked'],
      },
    });
    assert.equal(document.sourceProvider, sourceProvider);
    assert.equal(document.curation?.reviewStatus, 'approved_for_ingestion');
    assert.equal(document.verificationStatus, 'unverified_source_content');
  }
});
