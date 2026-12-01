# Canonical PES 2013 dt04.img — status (2026-12-01)

## Canonical binary identity

- File: `dt04.img`
- Size: 10,131,456 bytes
- SHA-256: `a96bc610a85a67387ccb2c7d5a043ad45c7e767a9553a353bc82d1c024b85945`
- AFS v80: 80 declared entries, 79 non-empty.
- Drive file ID: `17Z5l8Giym8Z0c6cHnKCGlIKEwreMJPOl`
- Google Drive bytes were downloaded and verified on 2026-12-01. Their size and SHA-256 match the canonical source exactly.
- Immutable source copy is archived in the private Supabase Storage bucket `dt04-canonical-source`, object `a96bc610a85a67387ccb2c7d5a043ad45c7e767a9553a353bc82d1c024b85945/dt04.img`.
- No source IMG file was overwritten. No binary replacement was uploaded to GitHub or Hugging Face.

## Supabase canonical ingestion — complete

Project: `PES` (`mdsjgjtlpieprfgzpigf`).

The AFS/WESYS structure and row dimensions were checked before ingestion. Seven slot payloads are archived with per-slot SHA-256 values and source offsets/record dimensions. Every imported row is versioned by the source SHA-256 and record index.

| Slot | Current decoded structure | Result |
|---|---|---|
| 30 | 326 × 132-byte TeamID-indexed records, plus 8-byte trailer | Raw record bytes and hashes stored. Field semantics remain opaque; no formation/tactic meaning is asserted. |
| 31 | 341 × 1,460-byte records | 20 localized 72-byte name fields per team, a 12-byte code fragment and 8 trailing bytes preserved. |
| 32 | 340 × 164-byte records | TeamIDs, 32 PlayerIDs and 32 shirt-number bytes per team. The 38 League 19 records are represented operationally in `public.dt04_team_lineups`. |
| 33 | Four TeamID-indexed subtables, 341 rows | Raw metadata fragments preserved as hex; used for TeamID crosswalk validation. |
| 35 | 330 × 316-byte TeamID-indexed records, plus 8-byte trailer | Raw record bytes and hashes stored. Field semantics remain opaque. |
| 36 | 1,000 × 228-byte player records | Separate special-player namespace: one DUMMY plus 999 active players. |
| 40 | 38 × 164-byte team records, plus 8-byte trailer | 38 rosters × 32 slots: 999 active references and 217 empty slots. |

### Separate player namespaces and roster tables

- Main pool: slot 26 / `public.pes`, 7,939 active players.
- Regular League 19 rosters: slot 32 / `public.dt04_team_lineups`, 38 teams, 1,216 slots, 1,001 active references, 215 empty slots; `player_namespace = dt04.slot26`.
- Special pool: slot 36 / `public.dt04_special_player_pool`, namespace `dt04.slot36`.
- Special 38-team rosters: slot 40 / `public.dt04_libertadores_rosters`, 1,216 slots, 999 active references, 217 empty slots; all 999 references resolve to the special pool.
- Numeric PlayerIDs overlap between slot 26 and slot 36. A PlayerID-only join is ambiguous; all special roster joins must include `player_namespace='dt04.slot36'`.
- The ordinal association of the 38 candidates is not historical equivalence between clubs.
- Slot 40 remains separate. `public.dt04_team_lineups` was restored from its original slot 32 snapshot; the prior 1,216-row slot 40 overlay was separately snapshotted before removal.

### Validation results

- Slot 40: 38 teams, 1,216 positions, 999 active references, 217 empty positions, 999 unique PlayerIDs, zero unresolved pool references, zero missing team crosswalks.
- Slot 32 operational materialization: 1,216/1,216 PlayerID positions match the canonical slot 32 source; 1,001/1,001 active shirt numbers match; zero main-pool PlayerIDs unresolved.
- Full private slot 32 snapshot: 1,216 rows.
- Full private superseded slot 40 operational overlay snapshot: 1,216 rows.
- Slot 40 canonical audit: 1,216 rows.
- Existing historical `public.pes_backup`: 7,939 rows; MD5 `cb97120a3a24b08b64071acc0345588e`, preserved.
- Earlier main player-pool name/name-on-shirt updates: 57 rows in each of `public.pes`, `public."dt04.img players"`, `public."Lista de Jogadores"` and `public.players`; private before-images and audit preserved.
- DENMARK (TeamID 15): 26 slot 32 lineup rows refreshed earlier with private backup/audit.
- Existing team-detail and league-membership tables were not modified by this canonical slot ingestion.

### Canonical Supabase tables

- `public.dt04_canonical_imports`
- `public.dt04_canonical_slot_payloads`
- `public.dt04_canonical_team_names`
- `public.dt04_canonical_team_metadata`
- `public.dt04_canonical_slot30_records`
- `public.dt04_canonical_team_rosters`
- `public.dt04_canonical_slot35_records`
- `public.dt04_special_player_pool`
- `public.dt04_libertadores_rosters`
- `public.dt04_canonical_ingest_log`

Raw payload bytes for all seven slots remain recoverable from the archived source IMG. The slot 30 and slot 35 fields are not semantically decoded beyond their TeamID-indexed record boundaries; field meanings are deliberately not guessed.

## Other service audit

- GitHub: this status manifest and `dt04_report.json` are refreshed to this source version. The old AI training report is preserved and clearly marked LEGACY / NOT CURRENT. The binary IMG itself is not stored in this repository.
- Hugging Face: the available `PESEditor/PES` dataset is a separate FaceGen/geometry resource, updated 2025-10-18; it is not the current player database. The connected token has read-only repository scopes (no `write-repos`), so no Hugging Face repo was changed.
- Lovable: the project uses the same Supabase project, but `PlayerSearch.tsx` and `SearchAndAnalytics.tsx` were found using `.from("PES")` instead of `.from("pes")`. Static player exports were also checked and at least the 57 audited name/name-on-shirt changes remain stale there. Those Lovable code/data artifacts are a separate outstanding sync task; they are not treated as fixed by the Supabase ingestion.

## Safety and provenance

- Source IMG and historical backups remain intact.
- No player IDs were merged across slot 26 and slot 36 namespaces.
- No ordinal equivalence to historical clubs is inferred from the 38 candidate order.
- Opaque slot 30/35 fields remain raw and inspectable; no invented semantics were added.
- A live PES 2013 execution test was not performed during this database ingestion.
