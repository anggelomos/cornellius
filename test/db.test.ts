import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { runMigrations, type Database } from '../src/db.ts';
import { notebooks, notes, quizItems, quizzes } from '../src/schema.ts';
import { testDb } from './helpers.ts';

/** The Postgres error behind a drizzle query error */
async function pgError(promise: Promise<unknown>) {
  const err = await promise.then(
    () => assert.fail('expected the database to refuse this'),
    (e: Error & { cause?: { message: string } }) => e,
  );
  return err.cause?.message ?? err.message;
}

test('migrations apply on top of the empty schema the bootstrap creates, and twice is a no-op', async () => {
  const client = new PGlite();
  await client.exec('CREATE SCHEMA cornellius');
  const db = drizzle({ client }) as unknown as Database;
  await runMigrations(db);
  await runMigrations(db);
  const tables = await client.query<{ tablename: string }>("SELECT tablename FROM pg_tables WHERE schemaname = 'cornellius' ORDER BY 1");
  assert.deepEqual(tables.rows.map((r) => r.tablename), ['__drizzle_migrations', 'notebooks', 'notes', 'quiz_items', 'quizzes']);
  const applied = await client.query<{ n: number }>('SELECT count(*)::int AS n FROM cornellius.__drizzle_migrations');
  assert.equal(applied.rows[0]!.n, fs.readdirSync('drizzle').filter((f) => f.endsWith('.sql')).length);
  const elsewhere = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'");
  assert.equal(elsewhere.rows[0]!.n, 0);
  await client.close();
});

test('notebooks: defaults, unique slug, and at most one current notebook', async () => {
  const { db } = await testDb();
  const [nb] = await db.insert(notebooks).values({ slug: 'ddia', title: 'DDIA', current: true }).returning();
  assert.equal(nb!.status, 'active');
  assert.deepEqual(nb!.chapters, []);
  assert.equal(nb!.activeChapter, null);

  assert.match(await pgError(db.insert(notebooks).values({ slug: 'ddia', title: 'Again' })), /notebooks_slug_unique/);
  assert.match(await pgError(db.insert(notebooks).values({ slug: 'sicp', title: 'SICP', current: true })), /notebooks_one_current/);
  await db.insert(notebooks).values({ slug: 'sicp', title: 'SICP', current: false });

  const chapters = [{ n: 1, name: 'Intro', file: 'material/chapters/01-intro.md', status: 'todo' as const, preOfferedAt: null, doneAt: null }];
  const [updated] = await db.update(notebooks).set({ chapters }).returning();
  assert.deepEqual(updated!.chapters, chapters);
});

test('notes: status only on questions, unique Telegram message id, reply_to links notes', async () => {
  const { db } = await testDb();
  const [nb] = await db.insert(notebooks).values({ slug: 'ddia', title: 'DDIA', current: true }).returning();
  const [concept] = await db.insert(notes).values({ type: 'concept', body: 'A log is append-only', notebookId: nb!.id, chapter: 1, telegramMessageId: 10 }).returning();
  const [reply] = await db
    .insert(notes)
    .values({ type: 'question', body: 'Why append-only?', status: 'open', notebookId: nb!.id, chapter: 1, telegramMessageId: 11, replyTo: concept!.id })
    .returning();
  assert.equal(reply!.replyTo, concept!.id);
  assert.ok(reply!.createdAt instanceof Date);

  assert.match(await pgError(db.insert(notes).values({ type: 'question', body: 'no status' })), /notes_status_only_for_questions/);
  assert.match(await pgError(db.insert(notes).values({ type: 'note', body: 'x', status: 'open' })), /notes_status_only_for_questions/);
  assert.match(await pgError(db.insert(notes).values({ type: 'note', body: 'dup', telegramMessageId: 10 })), /notes_telegram_message_id_unique/);
  // Messages that were never sent have no Telegram id, and several of them don't collide
  await db.insert(notes).values([{ type: 'bot_message', body: 'a' }, { type: 'bot_message', body: 'b' }]);
});

test('quizzes and items: score between 0 and 1, positions unique per quiz, items go with their quiz', async () => {
  const { db, client } = await testDb();
  const [nb] = await db.insert(notebooks).values({ slug: 'ddia', title: 'DDIA' }).returning();
  const [quiz] = await db.insert(quizzes).values({ notebookId: nb!.id, chapter: 2, kind: 'pre', artifactId: 'a1' }).returning();
  await db.insert(quizItems).values([
    { quizId: quiz!.id, position: 1, question: 'What is a log?', conceptTested: 'log' },
    { quizId: quiz!.id, position: 2, question: 'Why replicate?', conceptTested: 'replication' },
  ]);
  assert.match(await pgError(db.insert(quizItems).values({ quizId: quiz!.id, position: 1, question: 'dup', conceptTested: 'x' })), /quiz_items_quiz_position/);

  const [graded] = await db.update(quizzes).set({ score: 0.75 }).returning();
  assert.equal(graded!.score, 0.75);
  assert.match(await pgError(db.update(quizzes).set({ score: 1.5 })), /quizzes_score_range/);
  assert.match(await pgError(db.insert(quizzes).values({ notebookId: nb!.id, chapter: 3, kind: 'post', artifactId: 'a1' })), /quizzes_artifact_id_unique/);

  await client.exec(`DELETE FROM cornellius.quizzes WHERE id = ${quiz!.id}`);
  assert.equal((await db.select().from(quizItems)).length, 0);
});

test('migration 0002 maps nine-question onboarding states onto the eight, once, and leaves everything else alone', async () => {
  const { client, db } = await testDb();
  const legacy = (lastQuestion: number | null, stage = 'paused') => ({ stage, material: { readyAt: 'r', concepts: ['a'] }, lastQuestion, conversationIds: ['c'], startedAt: 's', doneAt: null });
  await db.insert(notebooks).values([
    { slug: 'q3', title: 'Q3', onboarding: legacy(3) as never },
    { slug: 'q9', title: 'Q9', onboarding: legacy(9, 'active') as never },
    { slug: 'none', title: 'None', onboarding: legacy(null, 'waiting_material') as never },
    { slug: 'new', title: 'New', onboarding: { ...legacy(3), questionSet: 2 } as never },
    { slug: 'old', title: 'Old' },
  ]);
  const migration = fs.readFileSync('drizzle/0002_onboarding_eight_questions.sql', 'utf8');
  await client.exec(migration);
  await client.exec(migration);
  const rows = await client.query<{ slug: string; onboarding: Record<string, unknown> | null }>('SELECT slug, onboarding FROM cornellius.notebooks ORDER BY id');
  const by = Object.fromEntries(rows.rows.map((r) => [r.slug, r.onboarding]));
  assert.deepEqual(by.q3, { ...legacy(2), questionSet: 2, legacyLastQuestion: 3 });
  assert.deepEqual(by.q9, { ...legacy(8, 'active'), questionSet: 2, legacyLastQuestion: 9 });
  assert.deepEqual(by.none, { ...legacy(null, 'waiting_material'), questionSet: 2, legacyLastQuestion: null });
  assert.deepEqual(by.new, { ...legacy(3), questionSet: 2 });
  assert.equal(by.old, null);
});
