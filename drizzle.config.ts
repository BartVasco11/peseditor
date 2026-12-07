import { config } from 'dotenv';
import { defineConfig } from 'drizzle-kit';

config({
  path: '.env.local',
});

const migrationDatabaseUrl =
  process.env.PES_MIGRATION_DATABASE_URL ?? process.env.POSTGRES_URL;

if (!migrationDatabaseUrl) {
  throw new Error('PES_MIGRATION_DATABASE_URL or POSTGRES_URL is not defined');
}

export default defineConfig({
  schema: './lib/db/schema.ts',
  out: './lib/db/migrations',
  dialect: 'postgresql',
  dbCredentials: {
    url: migrationDatabaseUrl,
  },
});
