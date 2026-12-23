import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { verifyBackblazeObject } from '../lib/storage/backblaze-b2';

function loadLocalEnv() {
  const envPath = resolve(process.cwd(), '.env.local');
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const separator = trimmed.indexOf('=');
    if (separator < 1) continue;
    const key = trimmed.slice(0, separator).trim();
    let value = trimmed.slice(separator + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadLocalEnv();

if (
  !process.env.BACKBLAZE_B2_READ_KEY_ID ||
  !process.env.BACKBLAZE_B2_READ_APPLICATION_KEY
) {
  throw new Error(
    'Set BACKBLAZE_B2_READ_KEY_ID and BACKBLAZE_B2_READ_APPLICATION_KEY in .env.local first.',
  );
}

async function main() {
  const result = await verifyBackblazeObject({
    objectKey:
      'pes-cerebro/source-archives/youtube-transcripts/youtube_transcripts_archive_20261221.jsonl.gz',
    expectedSha256:
      'bebb687454928381838c744b834a50cb033860a57a73c36ddc66574f57aa75d5',
    expectedContentLength: 365059,
  });

  process.stdout.write(
    JSON.stringify(
      {
        verified: result.sha256Matches && result.contentLengthMatches === true,
        contentLength: result.contentLength,
        sha256: result.sha256,
        sha256Matches: result.sha256Matches,
        contentLengthMatches: result.contentLengthMatches,
      },
      null,
      2,
    ),
  );
  if (!result.sha256Matches || result.contentLengthMatches !== true) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'B2 readback failed.');
  process.exitCode = 1;
});
