import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeFootballDocument } from '../lib/ingestion/football-document';
import {
  upsertFootballDocument,
  type FootballDocumentCollection,
} from '../lib/ingestion/football-document-store';

const document = normalizeFootballDocument({
  sourceUrl: 'https://example.org/history/player',
  sourceProvider: 'manual',
  title: 'Historical player profile',
  content: 'A verified source excerpt is not implied by ingestion.',
  language: 'en',
  corpus: 'football_general',
  sourceKind: 'historical_player_profile',
  collectedAt: '2026-12-09T12:00:00Z',
});

function createFakeCollection(): FootballDocumentCollection {
  const records = new Map<string, unknown>();

  return {
    async updateOne(filter, update) {
      if (records.has(filter.contentHash)) {
        return { matchedCount: 1, upsertedCount: 0 };
      }

      records.set(filter.contentHash, update.$setOnInsert);
      return { matchedCount: 0, upsertedCount: 1 };
    },
  };
}

test('inserts a document once and reports later attempts as duplicates', async () => {
  const collection = createFakeCollection();

  const first = await upsertFootballDocument(collection, document);
  const second = await upsertFootballDocument(collection, document);

  assert.deepEqual(
    { inserted: first.inserted, duplicate: first.duplicate },
    { inserted: true, duplicate: false },
  );
  assert.deepEqual(
    { inserted: second.inserted, duplicate: second.duplicate },
    { inserted: false, duplicate: true },
  );
  assert.equal(first.contentHash, second.contentHash);
});

test('fails closed when MongoDB confirms neither insert nor duplicate', async () => {
  const collection: FootballDocumentCollection = {
    async updateOne() {
      return { matchedCount: 0, upsertedCount: 0 };
    },
  };

  await assert.rejects(
    () => upsertFootballDocument(collection, document),
    /did not confirm an insert or an existing duplicate/,
  );
});
