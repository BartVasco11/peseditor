# Fine-tuning dataset readiness

Snapshot: 2026-12-20.

## Decision

**Fine-tuning is blocked.** No inspected candidate file contains chat-style supervised examples with reviewed assistant targets. No fine-tuning job was launched and no RAG corpus was automatically converted into training examples.

## Candidate data inspected

| File | Records | Structural result | Fine-tuning status |
| --- | ---: | --- | --- |
| `peseditor/data/players_clean.jsonl` | 7,939 | Structured player rows; valid JSONL; 7,939 unique IDs; 86 duplicate name/nationality groups | Not SFT |
| `peseditor-fix/football_chunks.jsonl` | 14,978 | RAG chunks; unique chunk IDs; non-empty content; zero content-hash mismatches | Not SFT |
| `Cerebro_Futebolistico/Dados/Cerebro_Futebolistico_piloto.jsonl` | 8 | Curated RAG pilot; 6 Qdrant records and 2 Pinecone records | Not SFT |

### Structured player candidate

The 7,939-row file contains 26 candidate numeric columns corresponding to the broad shape of Tabela_1. The audit found no missing or non-numeric candidate values and no values outside the expected 1–99 / 1–8 ranges.

It is not yet safe to treat it as current canonical training data:

- The file timestamp is 2026-02-25; the current canonical `dt04.img` status is dated 2026-12-01.
- No source SHA-256 manifest ties the JSONL rows to the current canonical binary.
- The mappings `shot_power` to Kicking Power and `mentality` to Tenacity require explicit semantic confirmation.
- Duplicate name/nationality groups must be resolved by source IDs and namespace, not by name-only deduplication.

The current canonical inventory distinguishes 7,939 main-pool players in `dt04.slot26` from 999 special-pool players in `dt04.slot36`. Those namespaces must remain separate; overlapping numeric PlayerIDs are not safe join keys by themselves.

## Legacy training report

`DT04_AI_TRAINING_REPORT.md` is explicitly marked LEGACY / NOT CURRENT. It describes a different binary (10,121,216 bytes, 2,048 AFS entries) and warns against using its old fingerprint or resource counts as current training labels.

The current canonical source is 10,131,456 bytes, SHA-256 `a96bc610a85a67387ccb2c7d5a043ad45c7e767a9553a353bc82d1c024b85945`, with 80 AFS entries.

## Requirements before fine-tuning

1. Define the supervised tasks and expected output contracts (for example: player reconstruction into the exact 26-line Tabela_1, attribute explanation, or historical-source arbitration).
2. Build source-linked examples from the current canonical source and curated historical references.
3. Review target answers for attribute semantics, historical context, source provenance, and namespace correctness.
4. Convert reviewed examples into the selected provider's supported chat fine-tuning JSONL format.
5. Validate role structure, empty messages, duplicates, train/validation leakage, source licensing, and distribution by era, position, and player type.
6. Keep a held-out evaluation set and compare the fine-tuned model against the current RAG baseline.

Do not convert raw RAG chunks or the legacy player export directly into SFT examples. They lack the supervised question/answer targets required to teach the intended behavior.
