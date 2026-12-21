# Football document ingestion (v2)

## Purpose and boundaries

This feature stores source documents used to research football history, football entities, and football video-game data. It is separate from canonical player/staff records and does not write to Supabase.

- Endpoint: `POST /api/football-ingestion`
- Authentication: signed-in regular account; guest sessions are rejected.
- Feature flag: `FOOTBALL_INGESTION_ENABLED=true`.
- Request limit: 300 KB.
- Runtime: Node.js.
- Document store: MongoDB `PES.football_document_ingestion`.
- Ingestion provenance and job audit: Prisma Postgres `pes_ingestion.ingestion_source` and `pes_ingestion.ingestion_job`.
- Preview application/auth data: MongoDB `PES.app_users`, `app_chats`, `app_messages`, `app_votes`, `app_documents`, `app_suggestions`, and `app_streams` (isolated from Production). `PES_APP_DATABASE_URL` points to a separate Neon Preview branch as a PostgreSQL fallback. Preview ingestion audit uses `PES_INGESTION_AUDIT_DATABASE_URL` on that dedicated branch; local or non-Preview environments fall back to `PES_PRISMA_DATABASE_URL`. The ingestion feature remains disabled in Production.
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

Allowed providers: `firecrawl`, `jina`, `tavily`, `scrapingbee`, `exa`, `parallel`, `manual`. Every automated provider requires an approved `curation` envelope; only `manual` submissions may omit it.

For a structured player source, add an `entityRecord` and set `corpus` to `football_players`:

```json
{
  "entityRecord": {
    "entityType": "player",
    "displayName": "Historical Player",
    "sourcePlayerId": "source-specific-player-id",
    "sourceGame": "PES 2013 PC",
    "versionLabel": "PES 2013",
    "nationality": "Brazil",
    "positions": ["SS", "AMF"],
    "attributes": { "Attack": 86, "DribbleAccuracy": 90 },
    "cards": { "P01": true, "S01": true }
  }
}
```

For staff, use `entityType: "staff"` and `corpus: "football_staff"`, with `sourceRole`, `sourceTeam`, and optional version metadata. The entity record is optional; free-text biographies are never guessed into structured version rows.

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

## Staging gate and curation provenance

The local Cérebro Futebolístico queue is a source manifest, not an approval list. Before a staged source is submitted, its payload must carry `curation.reviewStatus: "approved_for_ingestion"`. The endpoint rejects pending, rejected, excluded, `DO_NOT_CRAWL`, and route-excluded items. It stores queue status, suggested route, source document/paragraphs, source tiers, capture method/completeness, curatorial use, and review flags in MongoDB, Prisma audit metadata, and vector payload metadata.

Validate a local queue without ingesting it:

```bash
pnpm football:staging:validate "D:/path/to/ingestion_queue.jsonl"
```

The validator is read-only. It counts eligible, pending, excluded, duplicate, and invalid entries; it never fetches URLs or writes to a database.

**Current staging snapshot (2026-12-20):** 611 queue entries; 7 approved for ingestion, 1 rejected, 532 pending capture, 51 captured entries, 36 explicitly pending review/validation, 14 visual-inspection/transcription items, 2 manual-access items, and 4 excluded routes. The seven approved records are isolated in `Cerebro_Futebolistico/Staging/curated_ingestion_batch_20261220.jsonl`; the remaining 603 entries are not approved. No unreviewed staging content has been imported.

## Validation, provenance and canonical guard

- Only HTTP(S) source URLs are accepted.
- URL credentials, local/private/loopback destinations, and unsupported protocols are rejected.
- URL fragments are removed.
- Content is normalized to Unicode NFC and LF line endings.
- SHA-256 identity includes normalized source URL, corpus, lowercase language, and normalized content. When a structured `entityRecord` is supplied, its normalized fields are also included; documents without one retain the existing hash format.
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

## Prisma Postgres audit

After MongoDB persistence and the vector-index attempt, the endpoint records a deterministic source/job pair in `pes_ingestion.ingestion_source` and `pes_ingestion.ingestion_job`.

- `source_id` and `job_id` are deterministic from the document content hash.
- The audit stores source URL, source kind, corpus, language, date metadata, Mongo persistence status, and vector-index status.
- Writes use `ON CONFLICT DO NOTHING` and are idempotent.
- A structured `entityRecord` is accepted only with `football_players` or `football_staff`. It creates a source-scoped `person_entity` plus the corresponding `player_version` or `staff_version`, with canonical IDs left null and player matching status left pending.
- If a player/staff document has no structured `entityRecord`, the document and audit are still stored, but the response reports `entityReason=structured_entity_record_missing`; no version row is guessed from free text.
- Audit failure does not roll back a successful MongoDB document write. The API response reports `prismaAudit.recorded=false` and a non-sensitive reason.

## Vector indexing

After MongoDB persistence, the endpoint chunks the document (approximately 1,500 characters with overlap), generates Jina passage embeddings in batches, and routes vectors by corpus:

| Corpus | Destination | Collection / namespace |
| --- | --- | --- |
| `football_general` | Qdrant | `football_knowledge_v1` |
| `football_knowledge` | Qdrant | `football_knowledge_v1` |
| `football_games` | Pinecone + Qdrant lexical | `game-knowledge` + `pes_game_knowledge` |
| `football_players`, `football_staff`, `football_clubs`, `football_national_teams`, `football_organizations`, `football_competitions` | MongoDB document store | Dedicated entity indexing pending |

Vector IDs are deterministic from the document ID and chunk index, so retrying a request upserts the same vectors rather than creating duplicates. Each vector carries the source URL, title, corpus, language, content hash, chunk index, embedding model, and the initial unverified reliability state.

The entity-focused corpora remain persisted in MongoDB but are not yet sent to the general/game vector indexes; the response reports `vectorIndex.reason=domain_pipeline_pending` for those corpora. If vector credentials or a provider are unavailable for a supported vector corpus, MongoDB persistence still succeeds and the response reports `vectorIndex.indexed=false`. Provider errors are reported separately from document persistence. Retrying the same document attempts vector indexing again.

Required Preview variables:

- `JINA_API_KEY`
- `QDRANT_URL`
- `QDRANT_API_KEY`
- `PINECONE_API_KEY`
- `PINECONE_PES_DT04_HOST`
- `MONGODB_URI` (Preview app and document store)
- `FOOTBALL_INGESTION_ENABLED=true`
- `PES_APP_DATABASE_URL` (isolated Preview fallback)
- `PES_MIGRATION_DATABASE_URL` (Preview-only migration connection to the isolated branch)
- `PES_INGESTION_AUDIT_DATABASE_URL` (isolated Preview audit schema)
- `PES_NEON_FTS_DATABASE_URL` (read-only Preview lexical retrieval from approved chunks)
- `PES_PRISMA_DATABASE_URL` (local/non-Preview audit fallback; not selected by Preview while the dedicated audit URL is present)

These variables must be restricted to the feature branch Preview environment. No Production environment variable was changed.

## Responses

- HTTP 201: new document persisted.
- HTTP 200: content hash already existed.
- Both successful responses include `vectorIndex`, with `indexed`, `chunks`, and `reason`, plus `prismaAudit`, with `recorded`, `reason`, `entityPersisted`, and `entityReason`.
- HTTP 400/401/413: invalid payload, unauthenticated/unauthorized caller, or oversized body.
- HTTP 503: feature disabled or MongoDB/index/persistence unavailable.

No crawler execution or automatic external fetch is triggered by this endpoint.

## Local validation

```bash
pnpm exec biome check app/api/football-ingestion/route.ts lib/ingestion/mongodb.ts lib/ingestion/football-document.ts lib/ingestion/football-document-store.ts lib/ingestion/prisma-postgres-audit.ts lib/ai/football-vector.ts lib/ai/football-rag.ts
pnpm exec tsx --test tests/football-document-ingestion.test.ts tests/football-document-store.test.ts lib/ai/pollinations-image-model.unit.test.ts
pnpm exec tsc --noEmit --incremental false --pretty false
```

Unit tests use an in-memory fake collection; they do not connect to Atlas or write real documents.

## Preview smoke test

- The Preview home page returned HTTP 200.
- Authenticated `GET /api/football-rag/search` returned HTTP 200 with five results.
- The result set used `neon_fts`, `qdrant_lexical`, and `pinecone`; all five results had `curationStatus=approved_for_ingestion`.
- No Production deployment or database change was made.

## Approved batch 2026-12-20

- Ten sources are approved: seven technical/position references and three secondary/tertiary historical or attribute references.
- MongoDB: seven existing documents updated idempotently and three new documents inserted.
- Qdrant/Pinecone: 79 approved chunks indexed.
- Neon FTS: 79 approved chunks indexed in `football_rag.approved_chunks`; the app connects with a read-only role.
- Prisma audit: ten source rows and ten completed ingestion jobs.
- Remaining queue: 600 entries are not approved; 532 still await capture, 14 await visual transcription, and two require manual access. The remaining captured entries still require source-specific review.


## Canonical comparator and historical-peak attribute cap

Weaviate FootballKnowledgeIndex is the source of the canonical benchmark snapshot. Upstash Redis caches the snapshot under pes:canonical:benchmarks:v1 for 24 hours. The current expected population is 7,939 canonical player profiles and 70 canonical Staff profiles; the cache refuses to refresh or serve a snapshot with different counts or duplicate canonical IDs.

For every structured alternative player/staff version:

1. Resolve by explicit canonicalPlayerId / canonicalStaffId when supplied; otherwise resolve by normalized display name and nationality.
2. Keep homonyms distinct. Nationality is part of the identity key (Luis Suárez ESP/URU and Pepe BRA/POR).
3. If a canonical match is found, compare every numeric attribute with its canonical counterpart and persist min(alternative, canonical).
4. Record original values, capped values, cap events, canonical ID, matching method, canonical source hash, and unresolved attributes in raw_record and ingestion audit metadata.
5. Missing or unmapped attributes do not block the version row. Persist mapped numeric attributes only after applying min(alternative, canonical); keep unresolved numeric values in raw_record.attributeCap.unresolvedAttributes, never in attributes_json, until their crosswalk is verified.
6. Ambiguous identity, nationality conflict, invalid explicit ID, or unavailable benchmark also does not block metadata ingestion. Persist the version with canonical ID null, preserve nonnumeric metadata, and quarantine numeric attributes for later reconciliation. Never guess an Id.
7. If no canonical name match exists after a successful benchmark lookup, persist the version as noncanonical. A conflicting nationality is not treated as noncanonical; its numeric attributes remain quarantined until identity is resolved.
8. Persist age or ageRange, heightCm, weightKg, source season, and historical reference date/period when available. Missing physical fields remain explicitly listed in raw_record.physicalProfile.missingFields; do not copy the canonical age-25 snapshot into a different historical phase.

Supabase remains read-only. The Preview audit connection may be isolated in Neon, but person_entity, player_version, and staff_version are written only to PES_PRISMA_DATABASE_URL.

## Weaviate query capability status

The retrieval implementation now uses Weaviate REST near-vector search at `/v1/search/FootballKnowledgeIndex/near-vector`. When Cohere is configured, indexing and querying both use `embed-multilingual-v3.0`; the query is filtered by `embeddingModel` so vectors from different embedding spaces are never compared. The same Cohere query vector is reused for Qdrant and Weaviate. Jina is only the fallback when Cohere is not configured.

A previous Preview validation recorded five approved Weaviate matches. The older environment inventory documented Weaviate 1.33.1 with GraphQL disabled; the live cluster version has not been independently re-read in the current session. The REST near-vector endpoint must be capability-checked against the deployed version (the code-review finding cites 1.39.8+). Do not treat configuration presence alone as proof of a healthy Weaviate query path.

The RAG fusion now retains a bounded candidate set per provider, preserves provider identity for duplicate chunks, and includes the Cohere-backed Qdrant collection. This means approved Qdrant Cohere vectors and Neon FTS remain the operational retrieval fallback if Weaviate is unavailable or its REST query capability is unsupported. A failed Weaviate query does not suppress those results.

## Backblaze B2 object storage

Backblaze B2 replaces Vercel Blob for chat attachments and the new visual/document asset pipeline. The bucket is private; uploads use S3-compatible SigV4 presigned PUT URLs and downloads use short-lived signed GET redirects. The old Cloudflare Workers AI variables are unrelated to object storage and remain only for the optional image-generation provider.

### Chat attachments

- POST /api/files/upload accepts only small JSON metadata (filename, MIME type, byte size, and client-computed SHA-256); it never receives the binary body.
- The API checks the authenticated user's duplicate hash, creates a user-scoped object key, and returns a 15-minute S3-compatible presigned PUT URL.
- The browser sends the file directly to the private B2 bucket. This bypasses Vercel's function request-body limit and removes the old 5 MiB application limit.
- The client currently caps browser uploads at 1 GiB to bound memory while computing SHA-256 with Web Crypto. Backblaze single PUT supports up to 5 GiB; files above 5 GiB require multipart upload, which is not yet implemented.
- POST /api/files/complete verifies byte size, MIME type, and SHA-256 using a signed B2 HEAD request before writing metadata to MongoDB PES.chat_file_assets.
- The persistent application URL is /api/files/{assetId}; GET checks the authenticated owner and redirects to a fresh 15-minute B2 download URL.
- The B2 bucket CORS policy must allow PUT from the exact Vercel Preview origin and the signed Content-Type and x-amz-meta-sha256 headers.

### Visual assets and source images

1. POST /api/football-ingestion/assets/upload-url validates metadata, checks SHA-256 deduplication, and returns a 15-minute presigned PUT URL.
2. The client uploads the binary directly to B2 using the returned Content-Type and x-amz-meta-sha256 headers. Single PUT is supported up to 5 GB; multipart upload is not implemented yet.
3. POST /api/football-ingestion/assets/complete verifies byte size, MIME type, and SHA-256 through B2 HEAD, then stores metadata in MongoDB PES.football_visual_assets.
4. If OCR text is supplied, it is normalized and stored as a football document, then routed to the corpus destination. OCR candidate arrays and per-field validation states remain attached to the visual asset record.
5. OCR candidates are not automatically converted into player versions. For Glavisted, the name transcription is validated separately from nationality and position codes.

### Glavisted visual import checkpoint

- 700 OCR candidate names manually checked.
- 78 spelling corrections applied.
- Luis Suárez (Spain/Uruguay) and Pepe (Brazil/Portugal) remain distinct identities.
- 296 position codes and 60 nationality codes remain pending visual validation.
- A second OCR pass produced 527 proposed position/nationality splits and 173 unresolved rows. These are suggestions only; none were auto-approved. The 296 position-code and 60 nationality-code manual review queues remain authoritative.
- All 14 source images are approved for import.
- The T200 URL was reconciled against the original page HTML; all 14 image downloads now pass.

The approved images can be uploaded after the B2 bucket credentials are configured. Do not import the pending position/nationality codes as structured player versions.

### Required Backblaze environment

- BACKBLAZE_B2_ENDPOINT
- BACKBLAZE_B2_REGION
- BACKBLAZE_B2_BUCKET
- BACKBLAZE_B2_KEY_ID
- BACKBLAZE_B2_APPLICATION_KEY

Do not put application keys in source control. Configure them only in the isolated Preview environment until the B2 upload and download smoke tests pass.


### Backblaze bucket CORS

The browser-to-B2 visual asset upload requires a bucket CORS rule for the exact Vercel Preview origin (and, only after approval, the production origin):

- Allowed methods: PUT, GET, HEAD.
- Allowed request headers: Content-Type, x-amz-meta-sha256.
- Exposed response headers: Content-Length, Content-Type, x-amz-meta-sha256.
- Keep the bucket private; do not enable public bucket access.
