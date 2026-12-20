import { readFileSync, writeFileSync } from 'node:fs';

import { normalizeFootballDocument } from '../lib/ingestion/football-document';

const inputPath =
  'D:\\Bart\\Programas Gerais\\IAs\\ChatGPT\\Cerebro_Futebolistico\\Staging\\glavisted_vector_documents_20261220.jsonl';
const rows = readFileSync(inputPath, 'utf8')
  .split(/\r?\n/)
  .filter(Boolean)
  .map((line) => JSON.parse(line) as Record<string, unknown>);

const counts = new Map<string, number>();
const failures: Array<{ title: unknown; error: string }> = [];
for (const row of rows) {
  try {
    const normalized = normalizeFootballDocument(row);
    counts.set(normalized.corpus, (counts.get(normalized.corpus) ?? 0) + 1);
  } catch (error) {
    failures.push({ title: row.title, error: error instanceof Error ? error.message + ("issues" in error ? JSON.stringify((error as {issues?: unknown}).issues) : "") : "unknown" });
  }
}
writeFileSync(inputPath + '.validation-report.json', JSON.stringify({ rowCount: rows.length, normalizedCount: counts.size, counts: Object.fromEntries(counts), failures: failures.slice(0, 10), failureCount: failures.length }, null, 2));

if (rows.length !== 80) {
  throw new Error('Expected 80 approved Glavisted vector documents.');
}

console.log(
  JSON.stringify({
    validated: rows.length,
    corpora: Object.fromEntries(counts),
    approved: rows.every(
      (row) =>
        (row.curation as { reviewStatus?: string } | undefined)?.reviewStatus ===
        'approved_for_ingestion',
    ),
  }),
);
