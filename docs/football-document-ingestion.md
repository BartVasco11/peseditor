# Football document ingestion (v1)

## Scope

This first version adds a server-side validation and normalization boundary for football knowledge sources. It does not crawl websites, write to canonical player tables, or persist documents.

The endpoint is review-only by design. Successful requests return HTTP 202 with a normalized document and `persisted: false`. MongoDB persistence will be added through a dedicated server-only store adapter after the target database, collection, index, and duplicate policy are confirmed against the existing Atlas corpus.

## Endpoint

`POST /api/football-ingestion`

Requirements:

- authenticated regular account (guest sessions are rejected);
- `FOOTBALL_INGESTION_ENABLED=true` in the target environment;
- JSON request body no larger than 300 KB.

The endpoint is disabled by default. No production environment variable is changed by this code change.

## Payload

```json
{
  "sourceUrl": "https://example.org/player-profile",
  "sourceProvider": "firecrawl",
  "title": "Historical player profile",
  "content": "Extracted source text...",
  "language": "pt-BR",
  "corpus": "football_general",
  "sourceKind": "historical_player_profile",
  "collectedAt": "2026-12-09T10:00:00-03:00",
  "historicalReferenceDate": "1972-06-01",
  "referencePeriodStart": "1971-01-01",
  "referencePeriodEnd": "1973-12-31",
  "relatedSources": []
}
```

Allowed providers: `firecrawl`, `jina`, `tavily`, `scrapingbee`, `manual`.

Allowed corpora: `football_general`, `football_games`.

## Normalization and safety

- only HTTP(S) source URLs are accepted;
- credentials in URLs and local/private/loopback destinations are rejected;
- fragments are removed from source URLs;
- content is normalized to NFC and LF line endings;
- SHA-256 identity includes source URL, corpus, language, and normalized content;
- historical dates and reference-period bounds are retained;
- incoming content is always classified as `low` reliability and `unverified_source_content`.

The current hash is source-sensitive: identical text from two different URLs is not silently collapsed into one source record.

## Storage boundary

MongoDB Atlas is the intended document store, but this endpoint does not write to it yet. The existing Atlas corpus contains legacy records with different shapes and verification states. The repository contract is now implemented in `lib/ingestion/football-document-store.ts`: it uses an upsert with `$setOnInsert`, returns an explicit inserted/duplicate result, and fails closed if MongoDB confirms neither. Its index contract is a unique `contentHash` index plus lookup indexes for corpus/review state and source URL. Unit tests use a fake collection and do not touch a database. The application still has no MongoDB driver or Atlas runtime credential, and the connected Atlas MCP session is read-only; therefore the route remains review-only until the MongoDB write connection is enabled and configured. Do not write into existing `football_documents`; use a new `football_document_ingestion` collection. Do not write into existing `football_documents` until its legacy data and ownership semantics have been reconciled.

Supabase remains read-only for this workflow. Player attribute records and definitive canonical versions are out of scope.

## Local validation

Run the focused tests with:

```bash
pnpm exec tsx --test tests/football-document-ingestion.test.ts tests/football-document-store.test.ts
```

No crawling job or persistent write is triggered by these tests.
