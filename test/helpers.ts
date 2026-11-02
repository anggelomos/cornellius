import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { runMigrations, type Database } from '../src/db.ts';
import type { Logger } from '../src/log.ts';

// One in-process Postgres (PGlite) per test file, with the real migrations; starting one takes seconds
let shared: Promise<{ client: PGlite; db: Database }> | undefined;

/** The file's PGlite with every cornellius table emptied (tests in a file run one at a time) */
export async function testDb() {
  shared ??= (async () => {
    const client = new PGlite();
    // As in production, where scripts/bootstrap-db.sh creates the schema and its owner role
    await client.exec('CREATE SCHEMA cornellius');
    const db = drizzle({ client }) as unknown as Database;
    await runMigrations(db);
    return { client, db };
  })();
  const { client, db } = await shared;
  await client.exec('TRUNCATE cornellius.quiz_items, cornellius.quizzes, cornellius.notes, cornellius.notebooks RESTART IDENTITY CASCADE');
  return { client, db };
}

/** A logger that keeps its lines, for assertions */
export function memLog() {
  const lines: { level: string; obj: unknown; msg?: string }[] = [];
  const at = (level: string) => (obj: unknown, msg?: string) => void lines.push({ level, obj, msg });
  const log = { info: at('info'), warn: at('warn'), error: at('error'), debug: at('debug') } as unknown as Logger;
  return { log, lines };
}
