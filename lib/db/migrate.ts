import { config } from 'dotenv';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';

config({
  path: '.env.local',
});

const runMigrate = async () => {
  const migrationDatabaseUrl =
    process.env.PES_MIGRATION_DATABASE_URL ??
    (process.env.VERCEL_ENV === 'production' ? undefined : process.env.POSTGRES_URL);

  if (!migrationDatabaseUrl) {
    if (process.env.VERCEL_ENV === 'production') {
      console.log(
        'Skipping build-time production migrations. Apply production migrations through the controlled release process.',
      );
      return;
    }

    throw new Error('PES_MIGRATION_DATABASE_URL or POSTGRES_URL is not defined');
  }

  const connection = postgres(migrationDatabaseUrl, { max: 1 });
  const db = drizzle(connection);

  console.log('⏳ Running migrations...');

  const start = Date.now();
  await migrate(db, { migrationsFolder: './lib/db/migrations' });
  const end = Date.now();

  console.log('✅ Migrations completed in', end - start, 'ms');
  process.exit(0);
};

runMigrate().catch((err) => {
  console.error('❌ Migration failed');
  console.error(err);
  process.exit(1);
});
