import { readFileSync } from 'node:fs';
import { searchFootballVectors } from '../lib/ai/football-vector';

async function main() {
  const lines = readFileSync('D:\\Desktop\\IA\\Sistema.txt', 'utf8').split(/\r?\n/);
  const find = (prefix: string) => lines.find((line) => line.startsWith(prefix)) ?? '';
  process.env.COHERE_API_KEY = find('Cohere ').split(/\s+/, 2)[1];
  process.env.QDRANT_API_KEY = find('QDRANT_PES_DT04_API_KEY:').split(':').slice(1).join(':').trim();
  process.env.QDRANT_URL = find('QDRANT_PES_DT04_ENDPOINT:').split(':').slice(1).join(':').trim();
  const matches = await searchFootballVectors('Glavisted nationality code England', 5);
  console.log(JSON.stringify({
    count: matches.length,
    source: matches[0]?.source,
    titles: matches.map((match) => match.title_path?.[0] ?? null),
    curationStatuses: [...new Set(matches.map((match) => match.curation_status))],
  }));
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'cohere_retrieval_test_failed');
  process.exitCode = 1;
});
