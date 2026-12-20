import 'server-only';

import { ObjectId, type Db, type Document } from 'mongodb';

export type ChatFileAsset = Document & {
  filename: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
  objectKey: string;
  bucket: string;
  storageProvider: 'backblaze_b2';
  uploadedBy: string;
  createdAt: string;
};

function getCollection(db: Db) {
  return db.collection<ChatFileAsset>('chat_file_assets');
}

let indexesReady: Promise<void> | undefined;

async function ensureIndexes(db: Db) {
  const collection = getCollection(db);
  await collection.createIndex(
    { uploadedBy: 1, sha256: 1 },
    { name: 'uploadedBy_sha256_unique', unique: true },
  );
  await collection.createIndex(
    { objectKey: 1 },
    { name: 'objectKey_unique', unique: true },
  );
  await collection.createIndex(
    { uploadedBy: 1, createdAt: -1 },
    { name: 'uploadedBy_createdAt' },
  );
}

async function ensureIndexesOnce(db: Db) {
  if (!indexesReady) {
    indexesReady = ensureIndexes(db).catch((error: unknown) => {
      indexesReady = undefined;
      throw error;
    });
  }
  await indexesReady;
}

export async function findChatFileAssetByHash(
  db: Db,
  uploadedBy: string,
  sha256: string,
) {
  await ensureIndexesOnce(db);
  return getCollection(db).findOne({ uploadedBy, sha256 });
}

export async function persistChatFileAsset(
  db: Db,
  input: Omit<ChatFileAsset, '_id'>,
) {
  await ensureIndexesOnce(db);
  const collection = getCollection(db);
  const existing = await collection.findOne({
    uploadedBy: input.uploadedBy,
    sha256: input.sha256,
  });

  if (existing) {
    return {
      inserted: false,
      duplicate: true,
      assetId: String(existing._id),
      record: existing,
    };
  }

  try {
    const result = await collection.insertOne(input as ChatFileAsset);
    return {
      inserted: result.acknowledged,
      duplicate: false,
      assetId: String(result.insertedId),
      record: await collection.findOne({ _id: result.insertedId }),
    };
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 11000
    ) {
      const duplicate = await collection.findOne({
        uploadedBy: input.uploadedBy,
        sha256: input.sha256,
      });
      if (duplicate) {
        return {
          inserted: false,
          duplicate: true,
          assetId: String(duplicate._id),
          record: duplicate,
        };
      }
    }
    throw error;
  }
}

export async function findChatFileAssetById(
  db: Db,
  uploadedBy: string,
  assetId: string,
) {
  if (!ObjectId.isValid(assetId)) return null;
  await ensureIndexesOnce(db);
  return getCollection(db).findOne({
    _id: new ObjectId(assetId),
    uploadedBy,
  });
}
