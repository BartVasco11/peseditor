import { readFileSync } from 'node:fs';

import { normalizeFootballDocument } from '../lib/ingestion/football-document';
import { indexFootballDocumentVectors } from '../lib/ai/football-vector';

async function main() {
  const settings = readFileSync('D:\\Desktop\\IA\\Sistema.txt', 'utf8').split(/\r?\n/);
  const find = (prefix: string) => settings.find((line) => line.startsWith(prefix)) ?? '';
  const cohereKey = find('Cohere ').split(/\s+/, 2)[1];
  const qdrantKey = find('QDRANT_PES_DT04_API_KEY:').split(':').slice(1).join(':').trim();
  const qdrantUrl = find('QDRANT_PES_DT04_ENDPOINT:').split(':').slice(1).join(':').trim();
  if (![cohereKey, qdrantKey, qdrantUrl].every(Boolean)) {
    throw new Error('embedding_or_qdrant_credentials_missing');
  }
  Object.assign(process.env, {
    COHERE_API_KEY: cohereKey,
    QDRANT_API_KEY: qdrantKey,
    QDRANT_URL: qdrantUrl,
  });

  const collection = 'football_knowledge_cohere_v1';
  const collectionUrl = qdrantUrl.replace(/\/+$/, '') + '/collections/' + collection;
  const existing = await fetch(collectionUrl, {
    headers: { 'api-key': qdrantKey },
  });
  if (existing.status === 404) {
    const created = await fetch(collectionUrl, {
      method: 'PUT',
      headers: {
        'api-key': qdrantKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        vectors: { size: 1024, distance: 'Cosine' },
      }),
    });
    if (!created.ok) throw new Error('cohere_collection_create_failed_' + created.status);
  } else if (!existing.ok) {
    throw new Error('cohere_collection_inspection_failed_' + existing.status);
  }

  const staging = 'D:\\Bart\\Programas Gerais\\IAs\\ChatGPT\\Cerebro_Futebolistico\\Staging';
  const rows = readFileSync(staging + '\\glavisted_vector_documents_20261220.jsonl', 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);

  let indexed = 0;
  let chunks = 0;
  const errors: Array<{ title: string; reason: string }> = [];
  await new Promise((resolve) => setTimeout(resolve, 65000));
  for (const row of rows) {
    if (indexed > 0) await new Promise((resolve) => setTimeout(resolve, 1700));
    try {
      const document = normalizeFootballDocument(row);
      const result = await indexFootballDocumentVectors(document);
      if (!result.indexed) {
        errors.push({ title: document.title, reason: result.reason ?? 'not_indexed' });
      } else {
        indexed += 1;
        chunks += result.chunks;
      }
    } catch (error) {
      errors.push({
        title: typeof row.title === 'string' ? row.title : 'unknown_document',
        reason: error instanceof Error ? error.message.slice(0, 250) : 'unknown_error',
      });
    }
  }

  const statsResponse = await fetch(collectionUrl, {
    headers: { 'api-key': qdrantKey },
  });
  const stats = statsResponse.ok
    ? await statsResponse.json() as { result?: { points_count?: number; status?: string } }
    : {};
  console.log(JSON.stringify({
    collection,
    embeddingModel: 'embed-multilingual-v3.0',
    indexedDocuments: indexed,
    indexedChunks: chunks,
    failedDocuments: errors.length,
    errors,
    qdrantPoints: stats.result?.points_count,
    qdrantStatus: stats.result?.status,
  }));
  if (errors.length > 0) process.exitCode = 1;
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'glavisted_cohere_ingestion_failed');
  process.exitCode = 1;
});
