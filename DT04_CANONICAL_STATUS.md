# Canonical PES 2013 dt04.img — status (2026-12-01)

## Current canonical binary identity

- Filename: `dt04.img`
- Size: `10,131,456` bytes
- SHA-256: `a96bc610a85a67387ccb2c7d5a043ad45c7e767a9553a353bc82d1c024b85945`
- AFS version: `80`
- AFS entries: `80` declared, `79` non-empty
- Source: user-provided file attached to the working session.
- Google Drive reference: [dt04.img](https://drive.google.com/file/d/17Z5l8Giym8Z0c6cHnKCGlIKEwreMJPOl/view?usp=drive_link)
- Drive-byte verification: **not completed**. The Google Drive connector was not enabled in the current gateway; the URL and Drive file ID are recorded in Supabase, but the file was not downloaded from Drive.
- The SHA-256 above matches the canonical binary examined in the preceding working session.

## Supabase ingestion status

Supabase project: `PES` (`mdsjgjtlpieprfgzpigf`).

Verified complete:
- Main player-pool name/name-on-shirt updates: 57 rows in each of `public.pes`, `public."dt04.img players"`, `public."Lista de Jogadores"`, and `public.players`.
- Historical `public.pes_backup` retained unchanged.
- DENMARK (TeamID 15) lineup refreshed from slot 32: 26 rows, with private snapshots and audit rows.
- Slot 34 league membership reconciled against the 23-group slot 34: nine TeamIDs moved into League 19, TeamID 366 moved from League 9 to League 16, and TeamID 2472 was retained in team details but unassigned because it is absent from all current slot 34 groups.
- League membership and team-detail rows were snapshotted before the reconciliation.
- Slot 32 League 19 roster set materialized in `public.dt04_team_lineups`: 38 teams, 1,216 positions, 1,001 active PlayerIDs and 215 empty positions. All 1,001 active PlayerIDs resolve to the main `public.pes` pool, with no duplicate IDs in this group and no missing player-name resolutions.

Not yet complete:
- Slot 36 special player pool names/metadata and slot 40 roster-to-pool joins.
- Slot 31 multilingual team-name records.
- Slot 30 and slot 35 opaque TeamID-indexed record payloads.
- Slots 30/35 are not interpreted as formation or tactic attributes: only TeamID, record index, byte length, record hash and changed/not-changed status are safe to ingest until the field layout is established.

## Binary layouts established from the current source

| AFS slot | Current layout | Notes |
|---|---|---|
| 26 | 32-byte header + 7,940 × 228-byte player records | 7,939 active players and one DUMMY record |
| 30 | 32-byte header + 326 × 132-byte records + 8-byte trailer | 5 records differ from V3.14; field semantics remain opaque |
| 31 | 32-byte header + 341 × 1,460-byte records + 12-byte trailer | 20 localized name fields of 72 bytes plus a 20-byte trailer; localized text unchanged; trailer deltas on TeamIDs 22, 1128 and 1978 |
| 32 | 32-byte header + 340 × 164-byte records | 38 League 19 rosters; each record contains 32 PlayerIDs and 32 shirt bytes |
| 34 | 1,120-byte group directory | 23 groups; League 19 group maps to the 38 TeamIDs in slot 40 |
| 35 | 32-byte header + 330 × 316-byte records + 8-byte trailer | 13 records differ from V3.14; field semantics remain opaque |
| 36 | 32-byte header + 1,000 × 228-byte player records | Separate special-player namespace: DUMMY plus 999 active records |
| 40 | 32-byte header + 38 × 164-byte records + 8-byte trailer | 38 special-team rosters, each with 32 PlayerIDs and 32 shirt bytes |

The slot 36 special namespace must not be merged into the main player pool in slot 26. Numeric IDs can overlap between the two namespaces.

## Other services

- GitHub repository manifests are being refreshed. The binary itself is **not** replaced in GitHub: the binary upload path was not completed.
- Hugging Face account is authenticated as `BartVasco` and is an admin of org `PESEditor`, but the available token scopes are read-only (`read-repos`, no `write-repos`) and repository-search tools are disabled in the current gateway. No Hugging Face dataset/model was changed.
- Lovable project code was not changed in the preceding run because the workspace had no credits. This status file does not claim otherwise.

## Safety and provenance

- Do not use old binary blobs as current canonical source.
- Do not overwrite historical `pes_backup` or legacy reports.
- Do not reinterpret opaque slot 30/35 payloads without a verified field map.
- Keep special slot 36 IDs separate from main slot 26 IDs.
- Every imported row should retain this source SHA-256 and a source-slot/record index wherever applicable.
