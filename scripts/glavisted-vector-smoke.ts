import { readFileSync } from 'node:fs';
import { normalizeFootballDocument } from '../lib/ingestion/football-document';
import { indexFootballDocumentVectors } from '../lib/ai/football-vector';

async function main() {
  const settings = readFileSync('D:\\Desktop\\IA\\Sistema.txt', 'utf8').split(/\r?\n/);
  const find = (prefix: string) => settings.find((line) => line.startsWith(prefix)) ?? '';
  const jina = find('Jina AI ').split(/\s+/, 2)[1];
  const qdrantKey = find('QDRANT_PES_DT04_API_KEY:').split(':').slice(1).join(':').trim();
  const qdrantUrl = find('QDRANT_PES_DT04_ENDPOINT:').split(':').slice(1).join(':').trim();
  const weaviateUrl = find('WEAVIATE_URL:').split(':').slice(1).join(':').trim();
  const weaviateLine = settings.findIndex((line) => line.startsWith('Weaviate wcs-'));
  const weaviateKey = weaviateLine >= 0 ? settings[weaviateLine + 1]?.trim() : '';

  if (![jina, qdrantKey, qdrantUrl, weaviateUrl, weaviateKey].every(Boolean)) {
    throw new Error('vector_provider_credentials_incomplete');
  }
  Object.assign(process.env, {
    JINA_API_KEY: jina,
    QDRANT_API_KEY: qdrantKey,
    QDRANT_URL: qdrantUrl,
    WEAVIATE_URL: weaviateUrl,
    WEAVIATE_API_KEY: weaviateKey,
  });

  const batch = readFileSync(
    'D:\\Bart\\Programas Gerais\\IAs\\ChatGPT\\Cerebro_Futebolistico\\Staging\\glavisted_vector_documents_20261220.jsonl',
    'utf8',
  ).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  const document = normalizeFootballDocument(batch[0]);
  const result = await indexFootballDocumentVectors(document);
  if (!result.indexed) throw new Error(result.reason ?? 'vector_index_failed');
  console.log(JSON.stringify({
    indexed: result.indexed,
    corpus: document.corpus,
    documentId: document.documentId,
    chunks: result.chunks,
    qdrantConfigured: true,
    weaviateConfigured: true,
    jinaConfigured: true,
  }));
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'vector_smoke_failed');
  process.exitCode = 1;
});
