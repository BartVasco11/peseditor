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

function createFakeCollection() {
  const records = new Map<string, Record<string, unknown>>();

  const collection: FootballDocumentCollection = {
    async updateOne(filter, update) {
      const existing = records.get(filter.contentHash);
      if (existing) {
        if ('$set' in update) {
          records.set(filter.contentHash, { ...existing, ...update.$set });
        }
        return { matchedCount: 1, upsertedCount: 0 };
      }

      records.set(filter.contentHash, {
        ...update.$setOnInsert,
        ...('$set' in update ? update.$set : {}),
      });
      return { matchedCount: 0, upsertedCount: 1 };
    },
  };

  return { collection, records };
}

test('inserts a document once and reports later attempts as duplicates', async () => {
  const { collection } = createFakeCollection();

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

test('updates curation metadata on an existing duplicate without replacing source content', async () => {
  const { collection, records } = createFakeCollection();
  const curatedDocument = normalizeFootballDocument({
    sourceUrl: document.sourceUrl,
    sourceProvider: document.sourceProvider,
    title: document.title,
    content: document.content,
    language: document.language,
    corpus: document.corpus,
    sourceKind: document.sourceKind,
    collectedAt: document.collectedAt,
    curation: {
      reviewStatus: 'approved_for_ingestion',
      queueStatus: 'captured_full_page_curatorial_validated',
      sourceTiers: ['primary_source'],
      captureCompleteness: 'full_page',
    },
  });

  assert.equal(curatedDocument.contentHash, document.contentHash);
  await upsertFootballDocument(collection, document);
  const duplicate = await upsertFootballDocument(collection, curatedDocument);
  const stored = records.get(document.contentHash);

  assert.equal(duplicate.duplicate, true);
  assert.deepEqual(stored?.curation, curatedDocument.curation);
  assert.equal(stored?.content, document.content);
});
