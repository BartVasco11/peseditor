# Football document ingestion (v2)

## Purpose and boundaries

This feature stores source documents used to research football history, football entities, and football video-game data. It is separate from canonical player/staff records and does not write to Supabase.

- Endpoint: `POST /api/football-ingestion`
- Authentication: signed-in regular account; guest sessions are rejected.
- Feature flag: `FOOTBALL_INGESTION_ENABLED=true`.
- Request limit: 300 KB.
- Runtime: Node.js.
- Document store: MongoDB `PES.football_document_ingestion`.
- Embedding model: Jina `jina-embeddings-v3`, 1024 dimensions.

The feature flag and runtime variables must remain scoped to the isolated `feat/football-document-ingestion` Vercel Preview branch. Production is not enabled.

The legacy `PES.football_documents` collection is not read, modified, migrated, or deleted by this workflow.

## Payload

```json
{
  "sourceUrl": "https://example.org/player-profile",
  "sourceProvider": "manual",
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

## Validation, provenance and canonical guard

- Only HTTP(S) source URLs are accepted.
- URL credentials, local/private/loopback destinations, and unsupported protocols are rejected.
- URL fragments are removed.
- Content is normalized to Unicode NFC and LF line endings.
- SHA-256 identity includes normalized source URL, corpus, lowercase language, and normalized content.
- Historical reference dates and period bounds are retained.
- All documents submitted through this endpoint start at reliability `low` and status `unverified_source_content`; ingestion does not imply verification.
- Known canonical player roster exports and wide player-attribute rows are blocked from this document pipeline. Canonical player records must use the dedicated canonical workflow.

The hash is source-sensitive: identical text from different source URLs is not collapsed into one record.

## Persistence and idempotency

MongoDB persistence uses `updateOne({ contentHash }, { $setOnInsert: document }, { upsert: true })`. The first captured source record is preserved; later submissions with the same hash are reported as duplicates, not overwritten.

Required indexes:

- `contentHash_unique`: `{ contentHash: 1 }`, unique.
- `corpus_verification_collected`: `{ corpus: 1, verificationStatus: 1, collectedAt: -1 }`.
- `sourceUrl_collected`: `{ sourceUrl: 1, collectedAt: -1 }`.

## Vector indexing

After MongoDB persistence, the endpoint chunks the document (approximately 1,500 characters with overlap), generates Jina passage embeddings in batches, and routes vectors by corpus:

| Corpus | Destination | Collection / namespace |
| --- | --- | --- |
| `football_general` | Qdrant | `football_knowledge_v1` |
| `football_knowledge` | Qdrant | `football_knowledge_v1` |
| `football_games` | Pinecone | `game-knowledge` |
| `football_players`, `football_staff`, `football_clubs`, `football_national_teams`, `football_organizations`, `football_competitions` | MongoDB document store | Dedicated entity indexing pending |

Vector IDs are deterministic from the document ID and chunk index, so retrying a request upserts the same vectors rather than creating duplicates. Each vector carries the source URL, title, corpus, language, content hash, chunk index, embedding model, and the initial unverified reliability state.

The entity-focused corpora remain persisted in MongoDB but are not yet sent to the general/game vector indexes; the response reports `vectorIndex.reason=domain_pipeline_pending` for those corpora. If vector credentials or a provider are unavailable for a supported vector corpus, MongoDB persistence still succeeds and the response reports `vectorIndex.indexed=false`. Provider errors are reported separately from document persistence. Retrying the same document attempts vector indexing again.

Required Preview variables:

- `JINA_API_KEY`
- `QDRANT_URL`
- `QDRANT_API_KEY`
- `PINECONE_API_KEY`
- `PINECONE_PES_DT04_HOST`

These variables must be restricted to the feature branch Preview environment.

## Responses

- HTTP 201: new document persisted.
- HTTP 200: content hash already existed.
- Both successful responses include `vectorIndex`, with `indexed`, `chunks`, and `reason`.
- HTTP 400/401/413: invalid payload, unauthenticated/unauthorized caller, or oversized body.
- HTTP 503: feature disabled or MongoDB/index/persistence unavailable.

No crawler execution or automatic external fetch is triggered by this endpoint.

## Local validation

```bash
pnpm exec biome check app/api/football-ingestion/route.ts lib/ingestion/mongodb.ts lib/ingestion/football-document-store.ts lib/ai/football-vector.ts
pnpm exec tsx --test tests/football-document-ingestion.test.ts tests/football-document-store.test.ts
pnpm exec tsc --noEmit
```

Unit tests use an in-memory fake collection; they do not connect to Atlas or write real documents.
