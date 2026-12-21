import 'server-only';

import { MongoClient, type Collection, type Db } from 'mongodb';

import type { NormalizedFootballDocument } from './football-document';
import type { FootballVectorIndexResult } from '../ai/football-vector';
import {
  upsertFootballDocument,
  type FootballDocumentCollection,
} from './football-document-store';

const DATABASE_NAME = 'PES';
const COLLECTION_NAME = 'football_document_ingestion';
let indexesReady: Promise<void> | undefined;

declare global {
  // Reuse one connection pool across hot reloads and serverless invocations.
  // eslint-disable-next-line no-var
  var footballMongoClientPromise: Promise<MongoClient> | undefined;
}

function getMongoClientPromise() {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error('MONGODB_URI is not configured for this environment.');
  }

  if (!globalThis.footballMongoClientPromise) {
    const client = new MongoClient(uri, {
      appName: 'PES-Editor-Football-Ingestion',
      maxPoolSize: 10,
      minPoolSize: 0,
      serverSelectionTimeoutMS: 10_000,
      connectTimeoutMS: 10_000,
    });
    const connection = client.connect();
    globalThis.footballMongoClientPromise = connection;

    // A transient connection failure must not poison this serverless instance.
    void connection.catch(async () => {
      if (globalThis.footballMongoClientPromise === connection) {
        globalThis.footballMongoClientPromise = undefined;
      }
      await client.close().catch(() => undefined);
    });
  }

  return globalThis.footballMongoClientPromise;
}

export async function getPESMongoDb(): Promise<Db> {
  const client = await getMongoClientPromise();
  return client.db(DATABASE_NAME);
}

async function ensureIndexes(
  collection: Collection<NormalizedFootballDocument>,
) {
  const indexes = await collection.listIndexes().toArray();
  const hashIndex = indexes.find(
    (index) => index.name === 'contentHash_unique',
  );

  if (hashIndex?.unique !== true) {
    // Do not replace the old non-unique index until existing hashes are proven unique.
    const duplicateHashes = await collection
      .aggregate<{ _id: string; count: number }>([
        { $match: { contentHash: { $type: 'string', $ne: '' } } },
        { $group: { _id: '$contentHash', count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
        { $limit: 10 },
      ])
      .toArray();

    if (duplicateHashes.length > 0) {
      throw new Error(
        'Cannot enforce unique contentHash: duplicate hashes already exist in the ingestion collection.',
      );
    }

    if (hashIndex) {
      await collection.dropIndex('contentHash_unique');
    }

    await collection.createIndex(
      { contentHash: 1 },
      { name: 'contentHash_unique', unique: true },
    );
  }

  await collection.createIndex(
    { corpus: 1, verificationStatus: 1, collectedAt: -1 },
    { name: 'corpus_verification_collected' },
  );
  await collection.createIndex(
    { sourceUrl: 1, collectedAt: -1 },
    { name: 'sourceUrl_collected' },
  );
}

async function ensureIndexesOnce(
  collection: Collection<NormalizedFootballDocument>,
) {
  if (!indexesReady) {
    indexesReady = ensureIndexes(collection).catch((error: unknown) => {
      indexesReady = undefined;
      throw error;
    });
  }
  await indexesReady;
}

export async function persistFootballDocument(
  document: NormalizedFootballDocument,
) {
  const client = await getMongoClientPromise();
  const collection = client
    .db(DATABASE_NAME)
    .collection<NormalizedFootballDocument>(COLLECTION_NAME);

  await ensureIndexesOnce(collection);

  const storeCollection: FootballDocumentCollection = {
    updateOne: async (filter, update, options) => {
      try {
        const result = await collection.updateOne(filter, update, options);
        return {
          matchedCount: result.matchedCount,
          upsertedCount: result.upsertedCount,
        };
      } catch (error) {
        // Concurrent upserts can race before either sees the other's insert.
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          error.code === 11000
        ) {
          const existing = await collection.findOne({
            contentHash: document.contentHash,
          });
          if (existing) {
            return { matchedCount: 1, upsertedCount: 0 };
          }
        }
        throw error;
      }
    },
  };

  return upsertFootballDocument(storeCollection, document);
}

export async function updateFootballDocumentVectorIndex(
  documentId: string,
  vectorIndex: FootballVectorIndexResult,
) {
  const db = await getPESMongoDb();
  await db.collection(COLLECTION_NAME).updateOne(
    { documentId },
    { $set: { vectorIndex, updatedAt: new Date().toISOString() } },
  );
}
