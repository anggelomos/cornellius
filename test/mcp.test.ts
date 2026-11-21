import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { eq } from 'drizzle-orm';
import { createApp } from '../src/app.ts';
import { createCore } from '../src/core.ts';
import { mcpRouter } from '../src/mcp.ts';
import { createNotebooks } from '../src/notebooks.ts';
import { createOnboarding } from '../src/onboarding.ts';
import { notebooks, notes, quizItems, quizzes } from '../src/schema.ts';
import { createStore } from '../src/store.ts';
import { fakeTelegram, memLog, testDb, tmpStudyDir } from './helpers.ts';

const TOKEN = 'mcp-test-token';

async function setup() {
  const { db } = await testDb();
  const store = createStore(db);
  const tg = fakeTelegram();
  const { log, lines } = memLog();
  const studyDir = tmpStudyDir();
  const opened: string[] = [];
  const nbs = createNotebooks({
    db,
    studyDir,
    log,
    events: { chapterOpened: async (_n, c, first) => void opened.push(`open ${c.n} ${first}`), chapterDone: async (_n, c, done) => void opened.push(`done ${c.n} ${done}`) },
  });
  const core = createCore({ store, telegram: tg.api, chatId: 42, log });
  const conversations = { openOnboarding: async () => '', onboardingEvent: async () => {}, onboardingNotebook: () => null };
  const onboarding = createOnboarding({ notebooks: nbs, conversations, core, telegram: tg.api, chatId: 42, log });
  const queries: string[] = [];
  const query = {
    run: async (sql: string) => {
      queries.push(sql);
      if (/drop/i.test(sql)) throw new Error('Only SELECT (or WITH … SELECT) queries are allowed.');
      return { columns: ['n'], rows: [[3]], row_count: 1, cut_off: false, duration_ms: 1 };
    },
  };
  const server = createApp({ mcp: mcpRouter(TOKEN, { core, store, notebooks: nbs, onboarding, query, log, conversationId: () => '0b6c9a52-5b9d-4f0e-9b0e-3f2b8c1d2e3f' }) }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;

  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
  /** Calls a tool and returns its parsed JSON, or the error text */
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return r.isError ? { error: r.content[0]!.text } : JSON.parse(r.content[0]!.text);
  };
  const close = async () => {
    await client.close();
    server.close();
  };
  return { db, store, tg, nbs, studyDir, url, call, close, queries, opened, lines };
}

test('/mcp needs the bearer token', async () => {
  const s = await setup();
  try {
    const post = (auth?: string) =>
      fetch(s.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(auth ? { Authorization: auth } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
    assert.equal((await post()).status, 401);
    assert.equal((await post('Bearer wrong')).status, 401);
    assert.equal((await post(`Bearer ${TOKEN}`)).status, 200);
    assert.equal((await fetch(s.url, { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 405);
  } finally {
    await s.close();
  }
});

test('the tool list matches the design', async () => {
  const s = await setup();
  try {
    const client = new Client({ name: 't', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(s.url), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [
      'close_question', 'get_note', 'list_notes', 'list_quizzes', 'material_ready', 'move_notes', 'onboarding_progress', 'query_sql', 'search_notes', 'send_message', 'send_reaction', 'set_chapter', 'sync_notebook',
    ]);
    await client.close();
  } finally {
    await s.close();
  }
});

test('send_message replies to a note and saves an agent_reply in the open conversation; send_reaction reacts', async () => {
  const s = await setup();
  try {
    const [mine] = await s.db.insert(notes).values({ type: 'note', body: 'explain', telegramMessageId: 7 }).returning();
    const r = await s.call('send_message', { text: 'Here you go', reply_to_note_id: mine!.id });
    assert.equal(r.telegram_message_id, 1000);
    const [reply] = await s.db.select().from(notes).where(eq(notes.id, r.note_id));
    assert.deepEqual([reply!.type, reply!.replyTo, reply!.conversationId], ['agent_reply', mine!.id, '0b6c9a52-5b9d-4f0e-9b0e-3f2b8c1d2e3f']);
    assert.deepEqual(s.tg.calls[0]!.args, [42, 'Here you go', { replyTo: 7, buttons: undefined }]);

    const plain = await s.call('send_message', { text: 'Conversation wrapped up' });
    assert.equal((await s.store.getNote(plain.note_id))!.replyTo, null);
    assert.match((await s.call('send_message', { text: 'x', reply_to_note_id: 999 })).error, /No note 999/);

    assert.deepEqual(await s.call('send_reaction', { note_id: mine!.id, emoji: '🔥' }), { reacted: true });
    assert.deepEqual(s.tg.calls.at(-1), { method: 'setMessageReaction', args: [42, 7, '🔥'] });
  } finally {
    await s.close();
  }
});

test('list_notes filters by type, notebook, chapter, status and a Montevideo date range', async () => {
  const s = await setup();
  try {
    const [nb] = await s.db.insert(notebooks).values({ slug: 'ddia', title: 'DDIA', current: true }).returning();
    await s.db.insert(notes).values([
      { type: 'concept', body: 'late on Oct 31 (local)', notebookId: nb!.id, chapter: 1, createdAt: new Date('2026-11-01T02:30:00Z') },
      { type: 'concept', body: 'Nov 1 morning', notebookId: nb!.id, chapter: 1, createdAt: new Date('2026-11-01T12:00:00Z') },
      { type: 'question', body: 'Nov 1 late night (local)', status: 'open', notebookId: nb!.id, chapter: 2, createdAt: new Date('2026-11-02T02:00:00Z') },
      { type: 'note', body: 'Nov 2', createdAt: new Date('2026-11-02T15:00:00Z') },
    ]);
    const day = await s.call('list_notes', { since: '2026-11-01', until: '2026-11-01', order: 'asc' });
    assert.deepEqual(day.notes.map((n: { body: string }) => n.body), ['Nov 1 morning', 'Nov 1 late night (local)']);
    assert.equal(day.notes[1].created_at, '2026-11-01T23:00:00-03:00');
    assert.equal(day.notes[1].notebook, 'ddia');

    const filtered = await s.call('list_notes', { type: 'concept', notebook: 'ddia', chapter: 1 });
    assert.deepEqual(filtered.notes.map((n: { body: string }) => n.body), ['Nov 1 morning', 'late on Oct 31 (local)']);
    assert.equal((await s.call('list_notes', { status: 'open' })).count, 1);
    assert.equal((await s.call('list_notes', { limit: 2 })).count, 2);
    assert.match((await s.call('list_notes', { notebook: 'nope' })).error, /No notebook called "nope"/);
    assert.match((await s.call('list_notes', { since: 'yesterday' })).error, /isn't a date/);
  } finally {
    await s.close();
  }
});

test('search_notes and get_note', async () => {
  const s = await setup();
  try {
    const [concept] = await s.db.insert(notes).values({ type: 'concept', body: 'Compaction merges segments', title: 'LSM compaction' }).returning();
    const [reply] = await s.db.insert(notes).values({ type: 'question', body: 'how often?', status: 'open', replyTo: concept!.id }).returning();
    await s.db.insert(notes).values({ type: 'note', body: '100% sure_about_this' });
    assert.equal((await s.call('search_notes', { query: 'COMPACTION' })).count, 1);
    assert.equal((await s.call('search_notes', { query: 'lsm' })).count, 1);
    assert.equal((await s.call('search_notes', { query: '100%' })).count, 1);
    await s.db.insert(notes).values({ type: 'note', body: 'axb' });
    assert.equal((await s.call('search_notes', { query: 'a_b' })).count, 0); // _ is literal, not a wildcard
    const got = await s.call('get_note', { id: concept!.id });
    assert.equal(got.note.title, 'LSM compaction');
    assert.deepEqual(got.replies.map((r: { id: number }) => r.id), [reply!.id]);
    assert.equal((await s.call('get_note', { id: reply!.id })).reply_to_note.id, concept!.id);
    assert.match((await s.call('get_note', { id: 999 })).error, /No note 999/);
  } finally {
    await s.close();
  }
});

test('list_quizzes returns quizzes with their graded items per chapter and kind', async () => {
  const s = await setup();
  try {
    const [nb] = await s.db.insert(notebooks).values({ slug: 'ddia', title: 'DDIA' }).returning();
    const [pre] = await s.db.insert(quizzes).values({ notebookId: nb!.id, chapter: 3, kind: 'pre', score: 0.5, summary: 'Knows logs; gaps in compaction' }).returning();
    await s.db.insert(quizzes).values({ notebookId: nb!.id, chapter: 4, kind: 'pre' });
    await s.db.insert(quizItems).values([
      { quizId: pre!.id, position: 2, question: 'Why compaction?', conceptTested: 'compaction', answer: 'not sure', verdict: 'wrong', feedback: 'It reclaims space' },
      { quizId: pre!.id, position: 1, question: 'What is a log?', conceptTested: 'log', answer: 'append-only file', verdict: 'correct', feedback: 'Yes' },
    ]);
    const r = await s.call('list_quizzes', { notebook: 'ddia', chapter: 3, kind: 'pre' });
    assert.equal(r.count, 1);
    assert.deepEqual([r.quizzes[0].score, r.quizzes[0].summary, r.quizzes[0].notebook], [0.5, 'Knows logs; gaps in compaction', 'ddia']);
    assert.deepEqual(r.quizzes[0].items.map((i: { position: number; verdict: string; concept_tested: string }) => [i.position, i.verdict, i.concept_tested]), [[1, 'correct', 'log'], [2, 'wrong', 'compaction']]);
    assert.equal((await s.call('list_quizzes', {})).count, 2);
  } finally {
    await s.close();
  }
});

test('query_sql goes through the runner and its refusals come back as errors', async () => {
  const s = await setup();
  try {
    assert.deepEqual(await s.call('query_sql', { sql: 'SELECT count(*) AS n FROM notes' }), { columns: ['n'], rows: [[3]], row_count: 1, cut_off: false, duration_ms: 1 });
    assert.match((await s.call('query_sql', { sql: 'DROP TABLE notes' })).error, /Only SELECT/);
  } finally {
    await s.close();
  }
});

test('sync_notebook, set_chapter and close_question use the same rules as the commands', async () => {
  const s = await setup();
  try {
    const nb = await s.nbs.create('Book');
    assert.match((await s.call('sync_notebook')).error, /chapters\.json yet/);
    fs.writeFileSync(path.join(s.studyDir, 'notebooks', nb.slug, 'material', 'chapters.json'), JSON.stringify([{ n: 1, name: 'One', file: 'a' }, { n: 2, name: 'Two', file: 'b' }]));
    const synced = await s.call('sync_notebook', { notebook: 'book' });
    assert.deepEqual(synced.chapters.map((c: { n: number; status: string }) => [c.n, c.status]), [[1, 'todo'], [2, 'todo']]);

    const opened = await s.call('set_chapter', { chapter: 1 });
    assert.deepEqual([opened.active_chapter.n, opened.active_chapter.status, opened.first_open], [1, 'active', true]);
    assert.match((await s.call('set_chapter', {})).error, /exactly one/);
    assert.match((await s.call('set_chapter', { chapter: 2, done: true })).error, /exactly one/);
    assert.equal((await s.call('set_chapter', { done: true })).notebook_completed, false);
    await s.call('set_chapter', { chapter: 2 });
    assert.equal((await s.call('set_chapter', { done: true })).notebook_completed, true);
    assert.deepEqual(s.opened, ['open 1 true', 'done 1 false', 'open 2 true', 'done 2 true']);

    const [q] = await s.db.insert(notes).values({ type: 'question', body: 'why?', status: 'open' }).returning();
    assert.deepEqual(await s.call('close_question', { note_id: q!.id }), { closed: q!.id });
    assert.match((await s.call('close_question', { note_id: q!.id })).error, /already closed/);
    const [c] = await s.db.insert(notes).values({ type: 'concept', body: 'x' }).returning();
    assert.match((await s.call('close_question', { note_id: c!.id })).error, /isn't a question/);
  } finally {
    await s.close();
  }
});

test('move_notes moves the named study notes to a chapter, all or none, and sends nothing', async () => {
  const s = await setup();
  try {
    const chapters = (ns: number[]) => ns.map((n) => ({ n, name: `Chapter ${n}`, file: `chapters/0${n}.md`, status: 'todo' as const, preOfferedAt: null, doneAt: null }));
    // The Nov 21 case, as a fixture: three notes taken in chapter 2 that belong to chapter 3
    const [sf] = await s.db.insert(notebooks).values({ slug: 'software-factories-for-real-engineers', title: 'Software Factories for Real Engineers', current: true, activeChapter: 3, chapters: chapters([1, 2, 3, 4]) }).returning();
    const [other] = await s.db.insert(notebooks).values({ slug: 'ddia', title: 'DDIA', chapters: chapters([1, 5]) }).returning();
    const at = (nb: typeof sf, chapter: number | null) => ({ notebookId: nb!.id, chapter });
    const [a, b, c] = await s.db.insert(notes).values([
      { type: 'concept', title: 'Wayfinder Skill for Planning Work', body: "Wayfinder :- It's a skill that helps you plan work", ...at(sf, 2) },
      { type: 'concept', title: 'Wayfinder Ticket Types Overview', body: 'Wayfinder ticket types :- \n1. Grilling\n2. Research\n3. Task\n4. Prototype', ...at(sf, 2) },
      { type: 'note', body: 'Wayfinder creates a map with the description of the work we are trying to accomplish and child tickets', ...at(sf, 2) },
    ]).returning();
    const [reply] = await s.db.insert(notes).values({ type: 'agent_reply', body: 'Good summary', replyTo: c!.id, ...at(sf, 2) }).returning();
    const [onboardingAnswer] = await s.db.insert(notes).values({ type: 'note', body: 'I want to ship agents', ...at(sf, null) }).returning();
    const [helpNote] = await s.db.insert(notes).values({ type: 'note', body: '¿cómo creo un cuaderno?' }).returning();
    const [elsewhere] = await s.db.insert(notes).values({ type: 'concept', body: 'logs', ...at(other, 1) }).returning();
    const rows = async () => new Map((await s.db.select().from(notes)).map((r) => [r.id, r]));
    const before = await rows();

    const moved = await s.call('move_notes', { note_ids: [c!.id, a!.id, b!.id], chapter: 3 });
    assert.equal(moved.moved, 3);
    assert.deepEqual(moved.notes.map((n: { id: number; notebook: string; chapter: number }) => [n.id, n.notebook, n.chapter]), [
      [c!.id, sf!.slug, 3], [a!.id, sf!.slug, 3], [b!.id, sf!.slug, 3],
    ]);
    assert.deepEqual(Object.keys(moved.notes[0]), ['id', 'type', 'title', 'body', 'notebook', 'chapter', 'status', 'reply_to', 'conversation_id', 'created_at', 'edited_at']);
    assert.equal(moved.notes[1].title, 'Wayfinder Skill for Planning Work');
    let now = await rows();
    for (const id of [a!.id, b!.id, c!.id]) assert.ok(now.get(id)!.editedAt instanceof Date, `edited_at on ${id}`);
    assert.equal(now.get(reply!.id)!.chapter, 2); // a reply to a moved note stays where it was
    assert.deepEqual(s.tg.calls, []); // the agent confirms with send_message

    // A note without a chapter can get one; any chapter status is fine
    assert.equal((await s.call('move_notes', { note_ids: [onboardingAnswer!.id], chapter: 1 })).notes[0].chapter, 1);

    // To another notebook
    const across = await s.call('move_notes', { note_ids: [a!.id], chapter: 5, notebook: 'ddia' });
    assert.deepEqual([across.notes[0].notebook, across.notes[0].chapter], ['ddia', 5]);

    // Refusals: all or none
    now = await rows();
    const refuse = async (args: Record<string, unknown>, re: RegExp) => assert.match((await s.call('move_notes', args)).error, re);
    await refuse({ note_ids: [b!.id, 999999], chapter: 4 }, /No note with id 999999\. Nothing was moved/);
    await refuse({ note_ids: [b!.id, reply!.id], chapter: 4 }, new RegExp(`${reply!.id} is agent_reply`));
    await refuse({ note_ids: [b!.id, helpNote!.id], chapter: 4 }, /no notebook \(help mode\)/);
    await refuse({ note_ids: [b!.id, elsewhere!.id], chapter: 1 }, /different notebooks/);
    await refuse({ note_ids: [b!.id], chapter: 9 }, /has no chapter 9 \(chapters: 1, 2, 3, 4\)/);
    await refuse({ note_ids: [b!.id], chapter: 1, notebook: 'nope' }, /No notebook called "nope"/);
    await refuse({ note_ids: [], chapter: 1 }, /./);
    await refuse({ note_ids: Array.from({ length: 51 }, (_, i) => i + 1), chapter: 1 }, /./);
    assert.deepEqual(await rows(), now); // nothing changed
    assert.equal(before.size, now.size);
  } finally {
    await s.close();
  }
});

test('material_ready and onboarding_progress: the readiness contract and the point reached', async () => {
  const s = await setup();
  try {
    const nb = await s.nbs.create('Book');
    const concepts = ['logs', 'indexes', 'replication', 'consensus', 'streams'];
    assert.match((await s.call('material_ready', { key_concepts: concepts })).error, /chapters\.json yet/);
    assert.match((await s.call('material_ready', { key_concepts: ['a', 'b'] })).error, /key_concepts/);
    const dir = path.join(s.studyDir, 'notebooks', nb.slug);
    fs.writeFileSync(path.join(dir, 'material', 'chapters.json'), JSON.stringify([{ n: 1, name: 'One', file: 'chapters/01-one.md' }]));
    assert.match((await s.call('material_ready', { key_concepts: concepts })).error, /needs a summary for every chapter/);
    fs.writeFileSync(path.join(dir, 'material', 'chapters.json'), JSON.stringify([{ n: 1, name: 'One', file: 'chapters/01-one.md', summary: 'Logs, append-only storage and why it matters.' }]));
    assert.match((await s.call('material_ready', { key_concepts: concepts })).error, /Chapter 1's file .* missing or empty/);
    fs.writeFileSync(path.join(dir, 'material', 'chapters', '01-one.md'), '# One');
    const ready = await s.call('material_ready', { notebook: 'book', key_concepts: concepts });
    assert.deepEqual([ready.stage, ready.key_concepts, ready.chapters, ready.last_question], ['waiting_material', concepts, 1, null]);
    assert.match(ready.material_ready_at, /^\d{4}-\d\d-\d\dT.*-03:00$/);

    assert.match((await s.call('onboarding_progress', { question: 2 })).error, /hasn't started/);
    await s.nbs.setOnboarding(nb.id, { stage: 'active' });
    assert.match((await s.call('onboarding_progress', {})).error, /exactly one/);
    assert.match((await s.call('onboarding_progress', { question: 9 })).error, /question/);
    assert.equal((await s.call('onboarding_progress', { question: 8 })).last_question, 8);
    assert.equal((await s.call('onboarding_progress', { question: 5 })).last_question, 5);
    const synced = await s.call('sync_notebook', { notebook: 'book' });
    assert.equal(synced.chapters[0].summary, 'Logs, append-only storage and why it matters.');
    assert.equal((await s.call('onboarding_progress', { done: true })).stage, 'done');
  } finally {
    await s.close();
  }
});

test('list_notes filters by conversation ids', async () => {
  const s = await setup();
  try {
    const a = '00000000-0000-4000-8000-000000000001';
    const b = '00000000-0000-4000-8000-000000000002';
    await s.db.insert(notes).values([
      { type: 'note', body: 'in a', conversationId: a },
      { type: 'note', body: 'in b', conversationId: b },
      { type: 'note', body: 'in none' },
    ]);
    const got = await s.call('list_notes', { conversation_ids: [a, b], order: 'asc' });
    assert.deepEqual(got.notes.map((n: { body: string }) => n.body), ['in a', 'in b']);
    assert.match((await s.call('list_notes', { conversation_ids: ['nope'] })).error, /conversation_ids/);
  } finally {
    await s.close();
  }
});
