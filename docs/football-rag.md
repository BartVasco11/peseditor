# Football RAG search (hybrid)

The authenticated endpoint `GET /api/football-rag/search` combines lexical retrieval from Neon PostgreSQL and Qdrant with semantic retrieval from Qdrant, Pinecone, and Weaviate. Preview uses the read-only `PES_NEON_FTS_DATABASE_URL` on an isolated Neon branch and queries `football_rag.approved_chunks`; this avoids the exhausted original Neon branch and indexes only reviewed material. Qdrant provides a second lexical path. Retrieval from every provider is restricted to records whose `curation_status` (or Pinecone `curation_review_status`) is exactly `approved_for_ingestion`.

## Request

```http
GET /api/football-rag/search?q=futebol&limit=5
```

A valid application session is required. The `q` parameter must contain 1–200 characters. `limit` is clamped to 1–5.

## Retrieval pipeline

1. Normalize the query and search the Qdrant full-text indexes on `pes_language_lexical_v1`, `football_knowledge_v1`, and `pes_game_knowledge`.
2. If `NEON_DATABASE_URL` is configured, also run PostgreSQL `tsquery` retrieval from `football_rag.chunks`.
3. Generate a Jina `jina-embeddings-v3` query vector (1024 dimensions).
4. Search Qdrant `football_knowledge_v1` and `pes_game_knowledge`, Pinecone namespace `game-knowledge`, and Weaviate when configured.
5. Reject every lexical or semantic match without an explicit `approved_for_ingestion` curation status.
6. Fuse the remaining ranked results using source-tier-weighted Reciprocal Rank Fusion (RRF): `primary_reference` receives a 1.20 multiplier, `secondary_reference` receives 0.90, and unclassified sources retain 1.00.
7. Return the highest-ranked approved chunks with source provenance and retrieval-source labels.

The vector adapters accept Qdrant payload text in `text`, `content`, or `full_text`, and Pinecone metadata text in either `text` or `content`. They normalize existing `source_urls`/`source_path` fields and return curation provenance. Missing, pending, rejected, excluded, or unknown curation states are not eligible for RAG retrieval. Provider failures are isolated so an unavailable vector destination does not automatically suppress results from another available retrieval path.

## Response

The response contains `query`, `count`, and `results`. Each result includes:

- `chunkId`, `chunkIndex`, `content`
- `language`, `titlePath`, `sourceUrl`
- `sources` (one or more of `qdrant_lexical`, `neon_fts`, `qdrant`, `pinecone`)
- `curationStatus`, `sourceTiers`, and `captureCompleteness` when supplied by the source pipeline
- `score` (RRF fusion score)

Local source paths and credentials are not returned.

## Runtime variables

- `PES_NEON_FTS_DATABASE_URL` (Preview): read-only Neon connection to the isolated `peseditor-preview-runtime-20261220` branch and `football_rag.approved_chunks`. The original Neon branch remains quota-exhausted; this approved-only retrieval path does not fall back to the legacy `NEON_DATABASE_URL`.
- `JINA_API_KEY`: Jina embeddings.
- `QDRANT_URL` and `QDRANT_API_KEY`: Qdrant semantic retrieval.
- `PINECONE_PES_DT04_HOST` and `PINECONE_API_KEY`: Pinecone semantic retrieval.
- `WEAVIATE_URL` and `WEAVIATE_API_KEY`: Weaviate semantic retrieval.

For the feature rollout, vector credentials must be scoped to the `feat/football-document-ingestion` Preview branch. Do not configure them in Production as part of this work.

## Current data and validation notes

- The existing Neon source-corpus index has 14,978 chunks and 7,939 canonical PES 2013 player records in `football_rag.canonical_players`.
- Earlier local pilot validation used Jina `jina-embeddings-v3` with 1024 dimensions and confirmed retrieval from Qdrant and Pinecone.
- Qdrant full-text indexes are active on `content` and `curation_status` payload fields in `pes_language_lexical_v1`, `football_knowledge_v1`, and `pes_game_knowledge`. PES game documents are dual-indexed: Pinecone for semantic retrieval and Qdrant `pes_game_knowledge` for lexical retrieval.
- Ten explicitly approved source documents are present in MongoDB and audited in the isolated Preview Neon branch. Their 79 chunks are indexed in Qdrant/Pinecone and in the dedicated Neon `football_rag.approved_chunks` table. The Neon role used by the app is read-only. Existing MongoDB content was preserved on duplicate hashes.
- Neon read-only role validation returned 79 approved chunks across ten documents; full-text queries returned matching chunks for attribute and position terms.
- Local retrieval smoke test returned results from Qdrant lexical, Qdrant semantic, and Pinecone semantic paths. The curation gate rejected every pending/unknown source in the test; only approved records are eligible.
- Preview smoke test passed: the home page returned HTTP 200, and `GET /api/football-rag/search` returned HTTP 200 with five results. The result set included `neon_fts`, `qdrant_lexical`, and `pinecone`; all five results had `curationStatus=approved_for_ingestion`.

- A second Preview query for historical-player context returned five approved results, including the newly curated Pes Retro Stats and Football Ratings sources; retrieval sources included Neon FTS, Qdrant, and Pinecone.


## User-defined source hierarchy

The user's Prompt Base defines a primary/secondary reference hierarchy. The MongoDB `PES.pes_reference_sources` registry stores these URLs, access modes, and crawl status. Public web references are tagged `primary_reference` or `secondary_reference` in document curation metadata and vector payloads. Supabase, Lovable, Mistral, Firecrawl, and Google Drive URLs are treated as connector/local-sync resources rather than ordinary public crawl targets. The RRF multiplier favors primary sources while retaining secondary references as complementary evidence.

The local PES corpus is staged in MongoDB and indexed into Qdrant through resumable background jobs. The read-only Neon FTS branch and its canonical player table remain unchanged; do not write ingestion data through the read-only role.
