import type { NormalizedFootballDocument } from './football-document';

export type FootballDocumentUpsertResult = {
  inserted: boolean;
  duplicate: boolean;
  documentId: string;
  contentHash: string;
};

export type MongoUpdateOneResult = {
  matchedCount: number;
  upsertedCount: number;
};

export type FootballDocumentCollection = {
  updateOne(
    filter: { contentHash: string },
    update: { $setOnInsert: NormalizedFootballDocument },
    options: { upsert: true },
  ): Promise<MongoUpdateOneResult>;
};

/**
 * Idempotent persistence boundary for a MongoDB collection.
 *
 * The caller must provide a collection with a unique index on contentHash.
 * $setOnInsert preserves the first captured source record and never silently
 * overwrites evidence when the same source/content is ingested again.
 */
export async function upsertFootballDocument(
  collection: FootballDocumentCollection,
  document: NormalizedFootballDocument,
): Promise<FootballDocumentUpsertResult> {
  const result = await collection.updateOne(
    { contentHash: document.contentHash },
    { $setOnInsert: document },
    { upsert: true },
  );

  if (result.upsertedCount === 1) {
    return {
      inserted: true,
      duplicate: false,
      documentId: document.documentId,
      contentHash: document.contentHash,
    };
  }

  if (result.matchedCount === 1) {
    return {
      inserted: false,
      duplicate: true,
      documentId: document.documentId,
      contentHash: document.contentHash,
    };
  }

  throw new Error(
    'MongoDB did not confirm an insert or an existing duplicate.',
  );
}

export const FOOTBALL_DOCUMENT_INDEXES = [
  {
    name: 'contentHash_unique',
    key: { contentHash: 1 },
    unique: true,
  },
  {
    name: 'corpus_verification_collected',
    key: { corpus: 1, verificationStatus: 1, collectedAt: -1 },
  },
  {
    name: 'sourceUrl_collected',
    key: { sourceUrl: 1, collectedAt: -1 },
  },
] as const;
