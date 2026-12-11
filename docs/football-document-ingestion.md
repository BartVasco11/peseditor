# Football document ingestion (v1)

## Purpose and boundaries

This feature stores source documents used to research football history, football entities, and football video-game data. It is separate from canonical player/staff records and does not write to Supabase.

- Endpoint: `POST /api/football-ingestion`
- Authentication: signed-in regular account; guest sessions are rejected.
- Feature flag: `FOOTBALL_INGESTION_ENABLED=true`.
- Request limit: 300 KB.
- Runtime: Node.js (MongoDB official Node.js driver).
- Database/collection: `PES.football_document_ingestion`.

The feature flag and `MONGODB_URI` are configured only for the `feat/football-document-ingestion` Vercel Preview branch. Production is not enabled. The URI must use the dedicated `peseditor_ingestion_runtime` credential, scoped to `readWrite` on database `PES`; never use an Atlas organization administrator or `readWriteAnyDatabase` credential in application runtime.

The legacy `PES.football_documents` collection is not read, modified, migrated, or deleted by this workflow.

## Payload

```json
{
  "sourceUrl": "https://example.org/player-profile",
  "sourceProvider": "firecrawl",
  "title": "Historical player profile",
  "content": "Extracted source text...",
  "language": "pt-BR",
  "corpus": "football_players",
  "sourceKind": "historical_player_profile",
  "collectedAt": "2026-12-09T10:00:00-03:00",
  "historicalReferenceDate": "1972-06-01",
  "referencePeriodStart": "1971-01-01",
  "referencePeriodEnd": "1973-12-31",
  "relatedSources": []
}
```

Allowed providers: `firecrawl`, `jina`, `tavily`, `scrapingbee`, `manual`.

Allowed corpora:

- `football_general`: broad football concepts and historical context.
- `football_knowledge`: vocabulary, technical terminology, tactics, strategy, and applied football knowledge.
- `football_games`: football video-game knowledge, mechanics, editions, editing, and modding.
- `football_players`: player biographies, profiles, statistics, and historical records.
- `football_staff`: coaches and other football staff biographies and records.
- `football_clubs`: club profiles, histories, and records.
- `football_national_teams`: national-team profiles and records.
- `football_organizations`: federations, confederations, and other football organizations.
- `football_competitions`: competitions, tournaments, and historical records.

These corpus labels are routing metadata for document organization; they do not assert that a source has been fact-checked or that the record is a canonical entity.

## Validation and normalization

- Only HTTP(S) source URLs are accepted.
- URL credentials, local/private/loopback destinations, and unsupported protocols are rejected.
- URL fragments are removed.
- Content is normalized to Unicode NFC and LF line endings.
- SHA-256 identity includes normalized source URL, corpus, lowercase language, and normalized content.
- Historical reference dates and period bounds are retained.
- All documents submitted through this endpoint start at reliability `low` and status `unverified_source_content`; ingestion does not imply verification.

The hash is source-sensitive: identical text from different source URLs is not collapsed into one record.

## Persistence and indexes

The endpoint uses the official MongoDB Node.js driver through the server-only module `lib/ingestion/mongodb.ts`. A reusable connection pool connects to database `PES` and writes only to `football_document_ingestion`.

Writes use `updateOne({ contentHash }, { $setOnInsert: document }, { upsert: true })`. The first captured record is preserved; later submissions with the same hash are reported as duplicates, not overwritten. A duplicate-key race is handled by confirming the existing hash.

The build script runs `scripts/ensure-football-ingestion-indexes.ts` only when Vercel is building a Preview deployment from the exact feature branch. It checks for duplicate hashes before replacing the old non-unique hash index, creates the unique index, and verifies the returned index metadata has `unique: true`. It also creates the two lookup indexes. Outside that isolated Preview branch, the script is a no-op.

The application repeats the index check before persistence as a runtime safety net. If duplicate hashes exist, or the database credential cannot create/drop indexes, persistence fails closed. This migration is limited to the dedicated ingestion collection.

Required indexes:

- `contentHash_unique`: `{ contentHash: 1 }`, **unique**.
- `corpus_verification_collected`: `{ corpus: 1, verificationStatus: 1, collectedAt: -1 }`.
- `sourceUrl_collected`: `{ sourceUrl: 1, collectedAt: -1 }`.

Responses:
- HTTP 201: new document inserted (`persisted: true`, `inserted: true`).
- HTTP 200: content hash already existed (`persisted: true`, `duplicate: true`).
- HTTP 400/401/413: invalid payload, unauthenticated/unauthorized caller, or oversized body.
- HTTP 503: feature disabled or MongoDB/index/persistence unavailable.

No crawler execution or automatic external fetch is triggered by this endpoint.

## Local validation

```bash
pnpm exec biome check app/api/football-ingestion/route.ts lib/ingestion/mongodb.ts lib/ingestion/football-document-store.ts
pnpm exec tsx --test tests/football-document-ingestion.test.ts tests/football-document-store.test.ts
```

Unit tests use an in-memory fake collection; they do not connect to Atlas or write real documents.
