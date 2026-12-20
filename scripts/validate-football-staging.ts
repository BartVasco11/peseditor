import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

type StagingRow = {
  url?: unknown;
  status?: unknown;
  suggested_route?: unknown;
  source_tiers?: unknown;
};

function asText(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function isValidHttpUrl(value: string) {
  try {
    const parsed = new URL(value);
    return (
      ['http:', 'https:'].includes(parsed.protocol) &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

async function main() {
  const queuePath = process.argv[2] ?? process.env.PES_STAGING_QUEUE_PATH;
  if (!queuePath) {
    throw new Error(
      'Provide the reconciled JSONL queue path as the first argument or PES_STAGING_QUEUE_PATH.',
    );
  }

  const absolutePath = resolve(queuePath);
  const raw = await readFile(absolutePath, 'utf8');
  const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const rows = lines.map((line, index) => {
    try {
      return JSON.parse(line) as StagingRow;
    } catch {
      throw new Error(`Invalid JSONL at line ${index + 1}.`);
    }
  });

  const statusCounts: Record<string, number> = {};
  const routeCounts: Record<string, number> = {};
  const sourceTierCounts: Record<string, number> = {};
  const urlCounts = new Map<string, number>();
  let invalidUrls = 0;

  for (const row of rows) {
    const status = asText(row.status) || 'missing_status';
    const route = asText(row.suggested_route) || 'missing_route';
    statusCounts[status] = (statusCounts[status] ?? 0) + 1;
    routeCounts[route] = (routeCounts[route] ?? 0) + 1;

    const url = asText(row.url);
    if (isValidHttpUrl(url)) {
      const normalized = new URL(url).toString();
      urlCounts.set(normalized, (urlCounts.get(normalized) ?? 0) + 1);
    } else {
      invalidUrls += 1;
    }

    if (Array.isArray(row.source_tiers)) {
      for (const tier of row.source_tiers) {
        const value = asText(tier);
        if (value) sourceTierCounts[value] = (sourceTierCounts[value] ?? 0) + 1;
      }
    }
  }

  const excluded = rows.filter((row) =>
    /do_not_crawl|exclude/i.test(asText(row.suggested_route)),
  );
  const approved = rows.filter(
    (row) => asText(row.status) === 'approved_for_ingestion',
  );
  const eligible = approved.filter(
    (row) =>
      !/do_not_crawl|exclude/i.test(asText(row.suggested_route)) &&
      isValidHttpUrl(asText(row.url)),
  );
  const duplicates = [...urlCounts.values()].filter(
    (count) => count > 1,
  ).length;

  const report = {
    queuePath: absolutePath,
    total: rows.length,
    approvedForIngestion: approved.length,
    eligibleForIngestion: eligible.length,
    excludedByRoute: excluded.length,
    captured: rows.filter((row) => asText(row.status).startsWith('captured'))
      .length,
    capturedPendingReview: rows.filter(
      (row) =>
        asText(row.status).startsWith('captured') &&
        /pending|review|validation/i.test(asText(row.status)),
    ).length,
    pendingCapture: rows.filter((row) =>
      /pending_capture/i.test(asText(row.status)),
    ).length,
    visualTranscriptionPending: rows.filter((row) =>
      /visual_inspection.*transcription_pending/i.test(asText(row.status)),
    ).length,
    manualAccess: rows.filter((row) =>
      /manual_access/i.test(asText(row.status)),
    ).length,
    duplicateUrlGroups: duplicates,
    invalidUrls,
    statusCounts,
    routeCounts,
    sourceTierCounts,
  };

  process.stdout.write(JSON.stringify(report, null, 2));
  if (invalidUrls > 0) process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(
    error instanceof Error
      ? error.message
      : 'Unknown staging validation error.',
  );
  process.exit(1);
});
