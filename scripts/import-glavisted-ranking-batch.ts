import { readFile } from 'node:fs/promises';
import { MongoClient } from 'mongodb';

type RankingRecord = {
  sourceProvider: string;
  sourceUrl: string;
  rankingList: string;
  rank: number;
  reviewStatus: string;
  [key: string]: unknown;
};

async function main() {
const inputPath =
  process.argv[2] ??
  'D:\\Bart\\Programas Gerais\\IAs\\ChatGPT\\Cerebro_Futebolistico\\Staging\\glavisted_rankings_structured_batch_verified_20261220.jsonl';
const commit = process.argv.includes('--commit');
const uri = process.env.MONGODB_URI;

if (!uri) {
  throw new Error('MONGODB_URI is not configured.');
}

const lines = (await readFile(inputPath, 'utf8'))
  .split(/\r?\n/)
  .filter((line) => line.trim().length > 0);
const records = lines.map((line) => JSON.parse(line) as RankingRecord);

if (records.length !== 700) {
  throw new Error('Expected 700 source rows, received ' + records.length + '.');
}

const rankKeys = new Set<string>();
for (const record of records) {
  const key =
    record.sourceProvider +
    '|' +
    record.rankingList +
    '|' +
    record.rank;
  if (rankKeys.has(key)) throw new Error('Duplicate source rank: ' + key);
  rankKeys.add(key);
}

const client = new MongoClient(uri, {
  appName: 'PES-Cerebro-Glavisted-Structured-Ingestion',
  serverSelectionTimeoutMS: 12_000,
  connectTimeoutMS: 12_000,
  maxPoolSize: 2,
});

try {
  await client.connect();
  const db = client.db('PES');
  const collection = db.collection<RankingRecord>('glavisted_player_rankings');

  const duplicateGroups = await collection
    .aggregate([
      {
        $match: {
          sourceProvider: 'Glavisted',
          sourceUrl: { $type: 'string' },
          rankingList: { $type: 'string' },
          rank: { $type: 'number' },
        },
      },
      {
        $group: {
          _id: {
            sourceProvider: '$sourceProvider',
            rankingList: '$rankingList',
            rank: '$rank',
          },
          count: { $sum: 1 },
        },
      },
      { $match: { count: { $gt: 1 } } },
      { $limit: 20 },
    ])
    .toArray();

  if (duplicateGroups.length > 0) {
    throw new Error(
      'Existing duplicate source ranks prevent a safe unique index (' +
        duplicateGroups.length +
        ' groups).',
    );
  }

  const approved = records.filter(
    (record) =>
      record.reviewStatus === 'approved_for_structured_ranking_ingestion',
  ).length;
  const pending = records.length - approved;
  const sourceUrls = [...new Set(records.map((record) => record.sourceUrl))];
  const existingBefore = await collection.countDocuments({
    sourceProvider: 'Glavisted',
    sourceUrl: { $in: sourceUrls },
  });

  const summary = {
    database: 'PES',
    collection: 'glavisted_player_rankings',
    sourceRows: records.length,
    approvedRows: approved,
    pendingRows: pending,
    existingRowsBefore: existingBefore,
    duplicateGroups: duplicateGroups.length,
    mode: commit ? 'commit' : 'dry_run',
  };

  if (!commit) {
    process.stdout.write(JSON.stringify(summary) + '\n');
    process.exitCode = 0;
  } else {
    await collection.createIndex(
      { sourceProvider: 1, rankingList: 1, rank: 1 },
      {
        name: 'glavisted_source_list_rank_unique',
        unique: true,
      },
    );
    await collection.createIndex(
      { reviewStatus: 1, rankingList: 1, rank: 1 },
      { name: 'glavisted_review_status_rank' },
    );
    await collection.createIndex(
      { nameKey: 1, identityKey: 1 },
      { name: 'glavisted_identity_lookup' },
    );
    await collection.createIndex(
      { 'sourceImage.sha256': 1 },
      { name: 'glavisted_source_image_hash' },
    );

    let upserted = 0;
    let modified = 0;
    for (let start = 0; start < records.length; start += 100) {
      const batch = records.slice(start, start + 100);
      const result = await collection.bulkWrite(
        batch.map((record) => ({
          updateOne: {
            filter: {
              sourceProvider: record.sourceProvider,
              sourceUrl: record.sourceUrl,
              rankingList: record.rankingList,
              rank: record.rank,
            },
            update: {
              $set: {
                ...record,
                importedAt: new Date().toISOString(),
              },
              $setOnInsert: {
                createdAt: new Date().toISOString(),
              },
            },
            upsert: true,
          },
        })),
        { ordered: true },
      );
      upserted += result.upsertedCount;
      modified += result.modifiedCount;
    }

    const finalCounts = await collection
      .aggregate([
        {
          $match: {
            sourceProvider: 'Glavisted',
            sourceUrl: { $in: sourceUrls },
          },
        },
        {
          $group: {
            _id: '$reviewStatus',
            count: { $sum: 1 },
          },
        },
      ])
      .toArray();

    process.stdout.write(
      JSON.stringify({
        ...summary,
        mode: 'committed',
        upserted,
        modified,
        finalCounts,
      }) + '\n',
    );
  }
} finally {
  await client.close();
}
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'unknown_import_error';
  process.stderr.write(message + '\n');
  process.exitCode = 1;
});
