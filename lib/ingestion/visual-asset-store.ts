import 'server-only';

import { ObjectId, type Collection, type Db, type Document } from 'mongodb';

export type FootballVisualAssetRecord = Document & {
  fileName: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  sourceProvider: string;
  sourceKind: string;
  assetType: string;
  sourceUrl?: string;
  sourcePageUrl?: string;
  corpus?: string;
  title?: string;
  language?: string;
  width?: number;
  height?: number;
  objectKey: string;
  storageProvider: 'backblaze_b2';
  bucket: string;
  metadata?: Record<string, unknown>;
  ocrText?: string;
  ocrCandidateCount?: number;
  ocrCandidates?: Array<Record<string, unknown>>;
  nameValidationStatus?: string;
  positionCodeValidationStatus?: string;
  nationalityCodeValidationStatus?: string;
  ocrDocumentId?: string;
  curation?: Record<string, unknown>;
  collectedAt: string;
  createdAt: string;
  updatedAt: string;
};

let indexesReady: Promise<void> | undefined;

function getCollection(db: Db): Collection<FootballVisualAssetRecord> {
  return db.collection<FootballVisualAssetRecord>('football_visual_assets');
}

async function ensureIndexes(
  collection: Collection<FootballVisualAssetRecord>,
) {
  await collection.createIndex(
    { sha256: 1 },
    { name: 'sha256_unique', unique: true },
  );
  await collection.createIndex(
    { objectKey: 1 },
    { name: 'objectKey_unique', unique: true },
  );
  await collection.createIndex(
    { sourceProvider: 1, sourceKind: 1, collectedAt: -1 },
    { name: 'provider_kind_collected' },
  );
  await collection.createIndex(
    { assetType: 1, corpus: 1, collectedAt: -1 },
    { name: 'asset_corpus_collected' },
  );
}

async function ensureIndexesOnce(
  collection: Collection<FootballVisualAssetRecord>,
) {
  if (!indexesReady) {
    indexesReady = ensureIndexes(collection).catch((error: unknown) => {
      indexesReady = undefined;
      throw error;
    });
  }
  await indexesReady;
}

export async function findVisualAssetByHash(db: Db, sha256: string) {
  const collection = getCollection(db);
  await ensureIndexesOnce(collection);
  return collection.findOne({ sha256 });
}

export async function findVisualAssetById(db: Db, assetId: string) {
  if (!ObjectId.isValid(assetId)) return null;
  const collection = getCollection(db);
  await ensureIndexesOnce(collection);
  return collection.findOne({ _id: new ObjectId(assetId) });
}

export async function persistVisualAsset(
  db: Db,
  record: Omit<FootballVisualAssetRecord, '_id'>,
) {
  const collection = getCollection(db);
  await ensureIndexesOnce(collection);

  const existing = await collection.findOne({ sha256: record.sha256 });
  if (existing) {
    return {
      inserted: false,
      duplicate: true,
      assetId: String(existing._id),
      objectKey: existing.objectKey,
      record: existing,
    };
  }

  try {
    const result = await collection.updateOne(
      { sha256: record.sha256 },
      { $setOnInsert: record },
      { upsert: true },
    );
    const saved = await collection.findOne({ sha256: record.sha256 });

    if (!saved) {
      throw new Error('MongoDB did not confirm the visual asset record.');
    }

    return {
      inserted: result.upsertedCount === 1,
      duplicate: result.matchedCount === 1,
      assetId: String(saved._id),
      objectKey: saved.objectKey,
      record: saved,
    };
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 11000
    ) {
      const saved = await collection.findOne({ sha256: record.sha256 });
      if (saved) {
        return {
          inserted: false,
          duplicate: true,
          assetId: String(saved._id),
          objectKey: saved.objectKey,
          record: saved,
        };
      }
    }
    throw error;
  }
}
