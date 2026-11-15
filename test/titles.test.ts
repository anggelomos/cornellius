import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asc } from 'drizzle-orm';
import { createCore } from '../src/core.ts';
import { notes } from '../src/schema.ts';
import { createStore } from '../src/store.ts';
import { cleanTitle, createOpenRouterModel, createTitler, type TitleModel } from '../src/titles.ts';
import { fakeTelegram, memLog, testDb } from './helpers.ts';

const when = new Date();
const msg = (messageId: number, text: string) => ({ kind: 'message' as const, updateId: messageId, messageId, date: when, text, replyToMessageId: null });

/** A model that answers from a script: a string is a title, an Error a failure */
function scriptedModel(answers: (string | Error)[]) {
  const asked: { type: string; body: string }[] = [];
  const model: TitleModel = {
    async title(type, body) {
      asked.push({ type, body });
      const next = answers.shift() ?? new Error('script ran out');
      if (next instanceof Error) throw next;
      return next;
    },
  };
  return { model, asked };
}

async function setup(model: TitleModel | null) {
  const { db } = await testDb();
  const store = createStore(db);
  const { log, lines } = memLog();
  const waits: number[] = [];
  const titler = createTitler({ model, store, log, sleep: async (ms) => void waits.push(ms) });
  const core = createCore({ store, telegram: fakeTelegram().api, chatId: 42, log, afterSave: (n) => titler.queue(n), afterEdit: (n) => titler.queue(n) });
  const rows = () => db.select().from(notes).orderBy(asc(notes.id));
  return { db, store, titler, core, rows, lines, waits };
}

test('cleanTitle keeps one clean line', () => {
  assert.equal(cleanTitle('"Append-only logs."\nextra'), 'Append-only logs');
  assert.equal(cleanTitle('Title: **Replication lag**'), 'Replication lag');
  assert.equal(cleanTitle('x'.repeat(100)).length, 80);
  assert.equal(cleanTitle('  \n'), '');
});

test('concepts, questions and actions get a title; notes, bot messages and agent replies do not', async () => {
  const { model, asked } = scriptedModel(['Concept title', 'Action title', 'Question title']);
  const s = await setup(model);
  for (const [i, text] of ['- a concept', '!an action', '?a question', 'a plain note', '@ hello'].entries()) await s.core.handleUpdate(msg(i + 1, text));
  await s.core.send('bot says', { type: 'agent_reply' });
  await s.titler.idle();
  assert.deepEqual(asked.map((a) => a.type), ['concept', 'action', 'question']);
  assert.deepEqual((await s.rows()).map((r) => [r.type, r.title]), [
    ['concept', 'Concept title'],
    ['action', 'Action title'],
    ['question', 'Question title'],
    ['note', null],
    ['note', null],
    ['agent_reply', null],
  ]);
});

test('a note with a typed title keeps it and never asks the model', async () => {
  const { model, asked } = scriptedModel(['Generated']);
  const s = await setup(model);
  await s.core.handleUpdate(msg(1, '- Mine -: a concept with my own title'));
  await s.titler.idle();
  assert.deepEqual(asked, []);
  assert.deepEqual((await s.rows()).map((r) => [r.title, r.body]), [['Mine', 'a concept with my own title']]);
});

test('failures are retried 4 times with growing delays, then the title stays empty and the note is kept', async () => {
  const fail = () => new Error('OpenRouter 401: No auth credentials found');
  const { model, asked } = scriptedModel([fail(), fail(), fail(), fail(), fail()]);
  const s = await setup(model);
  await s.core.handleUpdate(msg(1, '- still saved'));
  await s.titler.idle();
  assert.equal(asked.length, 5);
  assert.deepEqual(s.waits, [2000, 4000, 8000, 16000]);
  const [row] = await s.rows();
  assert.deepEqual([row!.body, row!.title], ['still saved', null]);
  assert.equal(s.lines.filter((l) => l.msg === 'title failed').length, 5);
  assert.ok(s.lines.some((l) => l.level === 'error' && l.msg === 'title gave up; it stays empty'));
});

test('a retry that succeeds writes the title', async () => {
  const { model } = scriptedModel([new Error('timeout'), 'Second try']);
  const s = await setup(model);
  await s.core.handleUpdate(msg(1, '?why'));
  await s.titler.idle();
  assert.equal((await s.rows())[0]!.title, 'Second try');
  assert.deepEqual(s.waits, [2000]);
});

test('an edit re-titles the note, and a title made from the old text is dropped', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const model: TitleModel = {
    async title(_type, body) {
      if (body === 'old text') {
        await gate; // the first title is still being made while I edit
        return 'Old text title';
      }
      return 'New text title';
    },
  };
  const s = await setup(model);
  await s.core.handleUpdate(msg(1, '- old text'));
  await s.core.handleUpdate({ kind: 'edited_message', updateId: 2, messageId: 1, editDate: new Date(), text: '- new text' });
  release();
  await s.titler.idle();
  assert.equal((await s.rows())[0]!.title, 'New text title');
});

test('without a model nothing is queued and notes still save', async () => {
  const s = await setup(null);
  await s.core.handleUpdate(msg(1, '- no key yet'));
  await s.titler.idle();
  assert.equal((await s.rows())[0]!.title, null);
  assert.ok(s.lines.some((l) => l.msg === 'no title model configured (OPENROUTER_API_KEY empty); titles stay empty'));
});

test('resume picks up untitled notes from the last 24 h only', async () => {
  const { model, asked } = scriptedModel(['Recent']);
  const s = await setup(model);
  const now = new Date('2026-11-02T12:00:00Z');
  await s.db.insert(notes).values([
    { type: 'concept', body: 'recent', createdAt: new Date('2026-11-02T01:00:00Z') },
    { type: 'concept', body: 'too old', createdAt: new Date('2026-11-01T01:00:00Z') },
    { type: 'concept', body: 'has one', title: 'Done', createdAt: new Date('2026-11-02T02:00:00Z') },
    { type: 'note', body: 'plain', createdAt: new Date('2026-11-02T03:00:00Z') },
  ]);
  assert.equal(await s.titler.resume(now), 1);
  await s.titler.idle();
  assert.deepEqual(asked.map((a) => a.body), ['recent']);
});

test('the OpenRouter model sends the slug and returns a cleaned title; errors carry no key', async () => {
  const sent: { url: string; init: RequestInit }[] = [];
  const ok = (async (url: string, init: RequestInit) => {
    sent.push({ url, init });
    return new Response(JSON.stringify({ choices: [{ message: { content: '"Log compaction."' } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const model = createOpenRouterModel({ apiKey: 'sk-or-SECRET', model: 'xiaomi/mimo-v2.6-pro', fetch: ok });
  assert.equal(await model.title('concept', 'compaction drops old values'), 'Log compaction');
  const body = JSON.parse(sent[0]!.init.body as string);
  assert.equal(sent[0]!.url, 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(body.model, 'xiaomi/mimo-v2.6-pro');
  assert.match(body.messages[1].content, /compaction drops old values/);

  const denied = (async () => new Response(JSON.stringify({ error: { message: 'No auth credentials found' } }), { status: 401 })) as unknown as typeof fetch;
  const err: Error = await createOpenRouterModel({ apiKey: 'sk-or-SECRET', model: 'm', fetch: denied }).title('concept', 'x').catch((e) => e);
  assert.equal(err.message, 'OpenRouter 401: No auth credentials found');

  const empty = (async () => new Response(JSON.stringify({ choices: [{ message: { content: '' } }] }), { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(createOpenRouterModel({ apiKey: 'k', model: 'm', fetch: empty }).title('concept', 'x'), /empty title/);
});
