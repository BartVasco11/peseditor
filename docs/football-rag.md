# Football RAG search (hybrid)

The authenticated endpoint `GET /api/football-rag/search` is designed to combine lexical retrieval from Neon PostgreSQL with semantic retrieval from Qdrant and Pinecone. If `NEON_DATABASE_URL` is unavailable, it continues with the configured vector destinations.

## Request

```http
GET /api/football-rag/search?q=futebol&limit=5
```

A valid application session is required. The `q` parameter must contain 1–200 characters. `limit` is clamped to 1–5.

## Retrieval pipeline

1. Normalize the query and build a PostgreSQL `tsquery` for lexical retrieval.
2. Generate a Jina `jina-embeddings-v3` query vector (1024 dimensions).
3. Search Qdrant `football_knowledge_v1` and Pinecone namespace `game-knowledge`.
4. Fuse ranked results using Reciprocal Rank Fusion (RRF).
5. Return the highest-ranked chunks with source provenance and retrieval-source labels.

The vector adapters accept Qdrant payload text in `text`, `content`, or `full_text`, and Pinecone metadata text in either `text` or `content`. They also normalize existing `source_urls`/`source_path` fields and return curation provenance when available. Provider failures are isolated so an unavailable vector destination does not automatically suppress results from another available retrieval path.

## Response

The response contains `query`, `count`, and `results`. Each result includes:

- `chunkId`, `chunkIndex`, `content`
- `language`, `titlePath`, `sourceUrl`
- `sources` (one or more of `neon_fts`, `qdrant`, `pinecone`)
- `curationStatus`, `sourceTiers`, and `captureCompleteness` when supplied by the source pipeline
- `score` (RRF fusion score)

Local source paths and credentials are not returned.

## Runtime variables

- `NEON_DATABASE_URL` (optional): read-only Neon connection for `football_rag` lexical search. It is not configured in the current Preview branch; the Neon project/branch inspection returned HTTP 402 for account quota, so current verified retrieval is vector-only until that capacity/connection is restored.
- `JINA_API_KEY`: Jina embeddings.
- `QDRANT_URL` and `QDRANT_API_KEY`: Qdrant semantic retrieval.
- `PINECONE_PES_DT04_HOST` and `PINECONE_API_KEY`: Pinecone semantic retrieval.

For the feature rollout, vector credentials must be scoped to the `feat/football-document-ingestion` Preview branch. Do not configure them in Production as part of this work.

## Current data and validation notes

- The existing Neon source-corpus index has 14,978 chunks and 7,939 canonical PES 2013 player records in `football_rag.canonical_players`.
- Earlier local pilot validation used Jina `jina-embeddings-v3` with 1024 dimensions and confirmed retrieval from Qdrant and Pinecone.
- The Preview application integration still requires authenticated end-to-end testing after its environment variables are configured. Local unit tests do not prove remote provider connectivity or Preview deployment readiness.
