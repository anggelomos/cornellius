import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import pg from 'pg';

export const MIGRATIONS_DIR = fileURLToPath(new URL('../drizzle', import.meta.url));

/** Any drizzle Postgres database: node-postgres in production, PGlite in tests */
export type Database = PgDatabase<PgQueryResultHKT, Record<string, never>>;

/**
 * Applies pending drizzle-kit migrations, tracked in cornellius.__drizzle_migrations like drizzle's own migrator.
 * Drizzle's migrator first runs CREATE SCHEMA IF NOT EXISTS, which Postgres refuses without CREATE on the whole
 * database; the cornellius role only owns its schema (made by scripts/bootstrap-db.sh), so that step is skipped.
 * Copied from journal-bot.
 */
export async function runMigrations(db: Database) {
  const migrations = readMigrationFiles({ migrationsFolder: MIGRATIONS_DIR });
  await db.execute(sql`CREATE TABLE IF NOT EXISTS cornellius.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)`);
  await db.transaction(async (tx) => {
    // Serializes concurrent starts (e.g. the service and a script)
    await tx.execute(sql`LOCK TABLE cornellius.__drizzle_migrations IN EXCLUSIVE MODE`);
    const last = await tx.execute<{ created_at: string }>(sql`SELECT created_at FROM cornellius.__drizzle_migrations ORDER BY created_at DESC LIMIT 1`);
    const lastMillis = Number((last as unknown as { rows: { created_at: string }[] }).rows[0]?.created_at ?? -1);
    for (const m of migrations) {
      if (m.folderMillis <= lastMillis) continue;
      for (const stmt of m.sql) if (stmt.trim()) await tx.execute(sql.raw(stmt));
      await tx.execute(sql`INSERT INTO cornellius.__drizzle_migrations (hash, created_at) VALUES (${m.hash}, ${m.folderMillis})`);
    }
  });
}

/** Connects to Postgres as the cornellius role and applies pending migrations */
export async function connectDb(url: string) {
  // Fail fast when Postgres is down, so I get the error text instead of a silent wait
  const pool = new pg.Pool({ connectionString: url, max: 5, connectionTimeoutMillis: 5_000 });
  pool.on('error', () => {}); // an idle client dropped by Postgres; the next query reconnects
  const db = drizzle({ client: pool }) as unknown as Database;
  await runMigrations(db);
  return { db, close: () => pool.end() };
}
