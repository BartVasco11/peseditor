import { MongoClient } from 'mongodb';

const TARGET_BRANCH = 'feat/football-document-ingestion';
const DATABASE_NAME = 'PES';
const COLLECTION_NAME = 'football_document_ingestion';

async function main() {
  if (
    process.env.VERCEL_ENV !== 'preview' ||
    process.env.VERCEL_GIT_COMMIT_REF !== TARGET_BRANCH
  ) {
    console.log(
      'Skipping Atlas ingestion index migration outside the isolated Preview branch.',
    );
    return;
  }

  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error(
      'MONGODB_URI is required for the isolated Preview index migration.',
    );
  }

  const client = new MongoClient(uri, {
    appName: 'PES-Editor-Football-Ingestion-Migration',
    serverSelectionTimeoutMS: 15_000,
    connectTimeoutMS: 15_000,
  });

  try {
    await client.connect();
    const collection = client.db(DATABASE_NAME).collection(COLLECTION_NAME);
    const indexes = await collection.listIndexes().toArray();
    const hashIndex = indexes.find(
      (index) => index.name === 'contentHash_unique',
    );

    if (hashIndex?.unique !== true) {
      const duplicates = await collection
        .aggregate([
          { $match: { contentHash: { $type: 'string', $ne: '' } } },
          { $group: { _id: '$contentHash', count: { $sum: 1 } } },
          { $match: { count: { $gt: 1 } } },
          { $limit: 10 },
        ])
        .toArray();

      if (duplicates.length > 0) {
        throw new Error(
          'Unique-index migration stopped: duplicate contentHash values exist.',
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

    const verified = await collection.listIndexes().toArray();
    const verifiedHashIndex = verified.find(
      (index) => index.name === 'contentHash_unique',
    );

    if (verifiedHashIndex?.unique !== true) {
      throw new Error(
        'Atlas did not confirm contentHash_unique with unique: true.',
      );
    }

    console.log(
      'Atlas index migration verified: PES.football_document_ingestion.contentHash_unique is unique.',
    );
  } finally {
    await client.close();
  }
}

main().catch((error: unknown) => {
  console.error(
    'Football ingestion index migration failed:',
    error instanceof Error ? error.message : 'Unknown error.',
  );
  process.exitCode = 1;
});
