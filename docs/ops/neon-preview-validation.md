# Isolated Neon preview validation

This branch validates the PES Editor application schema and Auth/chat persistence against the newly provisioned `neon-vercel` project.

- Scope: Vercel Preview only (`test/neon-migration`).
- Database: dedicated Neon child branch `peseditor-preview-db-test`.
- Runtime and Drizzle migration connection variables are branch-scoped.
- Production environment variables and the existing production database are unchanged.
- The build runs the repository's existing Drizzle migrations; verify all expected application tables before exercising the preview.
- Do not promote this branch or change production database routing until existing production users/chats have a verified migration or an explicit migration decision.
