import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asc } from 'drizzle-orm';
import { createCore, HELP_TEXT, SAVE_FAILED_TEXT } from '../src/core.ts';
import { notebooks, notes } from '../src/schema.ts';
import { createStore, type Store } from '../src/store.ts';
import type { Update } from '../src/telegram-in.ts';
import { fakeTelegram, memLog, testDb } from './helpers.ts';

const ME = 42;
const when = new Date('2026-11-01T22:30:00-03:00');
const msg = (messageId: number, text: string, replyToMessageId: number | null = null): Update => ({
  kind: 'message', updateId: messageId, messageId, date: when, text, replyToMessageId,
});
const edit = (messageId: number, text: string): Update => ({
  kind: 'edited_message', updateId: 10_000 + messageId, messageId, editDate: new Date('2026-11-01T22:35:00-03:00'), text,
});

async function setup(store?: Store, tgOpts?: { failSend?: boolean }) {
  const { db } = await testDb();
  const tg = fakeTelegram(tgOpts);
  const { log, lines } = memLog();
  const saved: number[] = [];
  const edited: number[] = [];
  const core = createCore({
    store: store ?? createStore(db),
    telegram: tg.api,
    chatId: ME,
    log,
    afterSave: (n) => void saved.push(n.id),
    afterEdit: (n) => void edited.push(n.id),
  });
  const rows = () => db.select().from(notes).orderBy(asc(notes.id));
  return { db, tg, core, lines, rows, saved, edited };
}

test('each note type is saved with the current notebook and chapter, then gets a 👍', async () => {
  const s = await setup();
  const [nb] = await s.db.insert(notebooks).values({ slug: 'ddia', title: 'DDIA', current: true, activeChapter: 3 }).returning();
  for (const [i, text] of ['- a concept', '!an action', '?a question', 'a note', '@ help me'].entries()) await s.core.handleUpdate(msg(i + 1, text));

  assert.deepEqual(
    (await s.rows()).map((r) => [r.type, r.body, r.status, r.notebookId, r.chapter, r.telegramMessageId, r.createdAt.getTime()]),
    [
      ['concept', 'a concept', null, nb!.id, 3, 1, when.getTime()],
      ['action', 'an action', null, nb!.id, 3, 2, when.getTime()],
      ['question', 'a question', 'open', nb!.id, 3, 3, when.getTime()],
      ['note', 'a note', null, nb!.id, 3, 4, when.getTime()],
      ['note', 'help me', null, nb!.id, 3, 5, when.getTime()],
    ],
  );
  assert.deepEqual(
    s.tg.calls.map((c) => [c.method, ...c.args]),
    [1, 2, 3, 4, 5].map((id) => ['setMessageReaction', ME, id, '👍']),
  );
  assert.deepEqual(s.saved, [1, 2, 3, 4, 5]);
});

test('without a current notebook, notes are saved with no notebook or chapter', async () => {
  const s = await setup();
  await s.core.handleUpdate(msg(1, '- free concept'));
  const [row] = await s.rows();
  assert.equal(row!.notebookId, null);
  assert.equal(row!.chapter, null);
});

test('a bare @ is saved as an empty note', async () => {
  const s = await setup();
  await s.core.handleUpdate(msg(1, '@'));
  assert.deepEqual((await s.rows()).map((r) => [r.type, r.body]), [['note', '']]);
});

test('a reply links to the note it replies to, including the bot\'s messages; unknown targets stay unlinked', async () => {
  const s = await setup();
  await s.core.handleUpdate(msg(1, '- a log is append-only'));
  await s.core.handleUpdate(msg(2, 'and immutable', 1));
  const { note: botNote } = await s.core.send('A thought from me', { type: 'agent_reply' });
  await s.core.handleUpdate(msg(3, '?why', botNote!.telegramMessageId));
  await s.core.handleUpdate(msg(4, 'reply to something old', 999));
  const rows = await s.rows();
  assert.deepEqual(rows.map((r) => [r.body, r.replyTo]), [
    ['a log is append-only', null],
    ['and immutable', rows[0]!.id],
    ['A thought from me', null],
    ['why', botNote!.id],
    ['reply to something old', null],
  ]);
});

test('a redelivered message is not saved or reacted to twice', async () => {
  const s = await setup();
  await s.core.handleUpdate(msg(1, '- once'));
  await s.core.handleUpdate(msg(1, '- once'));
  assert.equal((await s.rows()).length, 1);
  assert.equal(s.tg.calls.filter((c) => c.method === 'setMessageReaction').length, 1);
  assert.deepEqual(s.saved, [1]);
});

test('a failed save sends the error text and no reaction', async () => {
  const { db } = await testDb();
  const real = createStore(db);
  const broken: Store = { ...real, insertNote: async (n) => (n.type === 'bot_message' ? real.insertNote(n) : Promise.reject(new Error('connection refused'))) };
  const s = await setup(broken);
  await s.core.handleUpdate(msg(1, '- lost?'));
  assert.deepEqual(s.tg.calls.map((c) => [c.method, c.args[1]]), [['sendMessage', SAVE_FAILED_TEXT]]);
  assert.deepEqual((await s.rows()).map((r) => [r.type, r.body]), [['bot_message', SAVE_FAILED_TEXT]]);
  assert.deepEqual(s.saved, []);
});

test('with the database down entirely, the error text still goes out', async () => {
  const { db } = await testDb();
  const down = new Error('connect ECONNREFUSED 127.0.0.1:5433');
  const store: Store = { ...createStore(db), currentNotebook: () => Promise.reject(down), insertNote: () => Promise.reject(down) };
  const s = await setup(store);
  await s.core.handleUpdate(msg(1, 'anything'));
  assert.deepEqual(s.tg.calls.map((c) => [c.method, c.args[1]]), [['sendMessage', SAVE_FAILED_TEXT]]);
  assert.ok(s.lines.some((l) => l.msg === 'sent message not stored'));
});

test('commands are never saved as notes; replies to them are bot messages', async () => {
  const s = await setup();
  await s.core.handleUpdate(msg(1, '/questions'));
  await s.core.handleUpdate(msg(2, '/start'));
  const rows = await s.rows();
  assert.deepEqual(rows.map((r) => [r.type, r.body, r.telegramMessageId]), [
    ['bot_message', "/questions isn't available yet.", 1000],
    ['bot_message', HELP_TEXT, 1001],
  ]);
  assert.equal(s.tg.calls.filter((c) => c.method === 'setMessageReaction').length, 0);
});

test('send: a reply goes out as a Telegram reply and is stored with reply_to and the conversation id', async () => {
  const s = await setup();
  await s.core.handleUpdate(msg(7, '@ explain'));
  const [mine] = await s.rows();
  const { messageId, note } = await s.core.send('Here is how', { type: 'agent_reply', replyToNoteId: mine!.id, conversationId: '6f1c6a8e-1d1a-4c1e-9a55-0b7c1c2a9f00' });
  assert.equal(messageId, 1000);
  const sendCall = s.tg.calls.find((c) => c.method === 'sendMessage')!;
  assert.deepEqual(sendCall.args, [ME, 'Here is how', { replyTo: 7, buttons: undefined }]);
  assert.deepEqual([note!.type, note!.replyTo, note!.conversationId, note!.telegramMessageId], ['agent_reply', mine!.id, '6f1c6a8e-1d1a-4c1e-9a55-0b7c1c2a9f00', 1000]);
});

test('send: a failed send throws and stores nothing', async () => {
  const s = await setup(undefined, { failSend: true });
  await assert.rejects(s.core.send('x', { type: 'bot_message' }), /Bad Gateway/);
  assert.equal((await s.rows()).length, 0);
});

test('edits update the note, keep or set question status, clear the title, and never re-save', async () => {
  const s = await setup();
  await s.core.handleUpdate(msg(1, '- old text'));
  const [before] = await s.rows();
  await s.db.update(notes).set({ title: 'Old title' });

  await s.core.handleUpdate(edit(1, '?@ now a question'));
  let [row] = await s.rows();
  assert.deepEqual([row!.type, row!.body, row!.status, row!.title, row!.id], ['question', 'now a question', 'open', null, before!.id]);
  assert.ok(row!.editedAt instanceof Date);

  await s.db.update(notes).set({ status: 'closed' });
  await s.core.handleUpdate(edit(1, '? still a question'));
  [row] = await s.rows();
  assert.equal(row!.status, 'closed');

  await s.core.handleUpdate(edit(1, 'a plain note now'));
  [row] = await s.rows();
  assert.deepEqual([row!.type, row!.status], ['note', null]);

  assert.deepEqual(s.edited, [before!.id, before!.id, before!.id]);
  assert.deepEqual(s.saved, [before!.id]); // the edit never counts as a new note (and never wakes)
  assert.equal((await s.rows()).length, 1);
});

test('edits into a command, of a command, or of unknown messages are ignored', async () => {
  const s = await setup();
  await s.core.handleUpdate(msg(1, '- keep me'));
  await s.core.handleUpdate(edit(1, '/stop'));
  await s.core.handleUpdate(edit(2, 'never stored'));
  assert.deepEqual((await s.rows()).map((r) => [r.type, r.body, r.editedAt]), [['concept', 'keep me', null]]);
  assert.deepEqual(s.edited, []);
});

test('an edit that changes nothing keeps the title', async () => {
  const s = await setup();
  await s.core.handleUpdate(msg(1, '- same'));
  await s.db.update(notes).set({ title: 'Kept' });
  await s.core.handleUpdate(edit(1, '-  same '));
  const [row] = await s.rows();
  assert.equal(row!.title, 'Kept');
  assert.deepEqual(s.edited, []);
});

test('a typed title (`title -: body`) is saved with the note, and edits keep, change or drop it', async () => {
  const s = await setup();
  await s.core.handleUpdate(msg(1, '- Compaction -: keeps the last value per key'));
  let [row] = await s.rows();
  assert.deepEqual([row!.type, row!.title, row!.body], ['concept', 'Compaction', 'keeps the last value per key']);

  await s.core.handleUpdate(edit(1, '- Compaction -: keeps the last value per key'));
  assert.deepEqual(s.edited, []); // nothing changed

  await s.core.handleUpdate(edit(1, '- Log compaction -: keeps the last value per key'));
  [row] = await s.rows();
  assert.deepEqual([row!.title, row!.body], ['Log compaction', 'keeps the last value per key']);

  await s.core.handleUpdate(edit(1, '- keeps only the last value'));
  [row] = await s.rows();
  assert.deepEqual([row!.title, row!.body], [null, 'keeps only the last value']); // the title step writes a new one
  assert.equal(s.edited.length, 2);
});

test('button taps are answered', async () => {
  const s = await setup();
  await s.core.handleUpdate({ kind: 'callback_query', updateId: 1, callbackQueryId: 'cb', data: 'x', messageId: 5 });
  assert.deepEqual(s.tg.calls, [{ method: 'answerCallbackQuery', args: ['cb'] }]);
});
