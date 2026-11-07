import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { asc, eq } from 'drizzle-orm';
import { createCommands } from '../src/commands.ts';
import { createCore } from '../src/core.ts';
import { createNotebooks } from '../src/notebooks.ts';
import { notebooks, notes } from '../src/schema.ts';
import { createStore } from '../src/store.ts';
import { fakeTelegram, memLog, testDb, tmpStudyDir } from './helpers.ts';

let nextId = 1;
const msg = (text: string, replyToMessageId: number | null = null) => {
  const id = nextId++;
  return { kind: 'message' as const, updateId: id, messageId: id, date: new Date(), text, replyToMessageId };
};

async function setup() {
  const { db } = await testDb();
  const store = createStore(db);
  const studyDir = tmpStudyDir();
  const tg = fakeTelegram();
  const { log } = memLog();
  const onboarded: number[] = [];
  const nbs = createNotebooks({ db, studyDir, log });
  let core: ReturnType<typeof createCore>;
  const commands = createCommands({ notebooks: nbs, store, say: (t, r) => core.say(t, r), log, notebookCreated: async (nb) => void onboarded.push(nb.id) });
  core = createCore({ store, telegram: tg.api, chatId: 42, log, onCommand: commands.handle });
  /** Sends a message and returns the bot's replies to it */
  const send = async (text: string, replyTo: number | null = null) => {
    const before = tg.calls.length;
    const m = msg(text, replyTo);
    await core.handleUpdate(m);
    return { id: m.messageId, replies: tg.calls.slice(before).filter((c) => c.method === 'sendMessage').map((c) => c.args[1] as string) };
  };
  const setChapters = (count: number) =>
    db.update(notebooks).set({ chapters: Array.from({ length: count }, (_, i) => ({ n: i + 1, name: `Part ${i + 1}`, file: `f${i}`, status: 'todo' as const, preOfferedAt: null, doneAt: null })) });
  return { db, studyDir, send, onboarded, setChapters };
}

test('/notebook new creates the notebook and its folder, makes it current, and asks for the material', async () => {
  const s = await setup();
  const { replies } = await s.send('/notebook new Designing Data-Intensive Applications');
  assert.match(replies[0]!, /^📓 Created Designing Data-Intensive Applications \(designing-data-intensive-applications\)\. It's now the current notebook/);
  assert.ok(fs.existsSync(path.join(s.studyDir, 'notebooks', 'designing-data-intensive-applications', 'progress.md')));
  const [nb] = await s.db.select().from(notebooks);
  assert.deepEqual(s.onboarded, [nb!.id]);
  assert.match((await s.send('/notebook new Designing Data-Intensive Applications')).replies[0]!, /\(designing-data-intensive-applications-2\)/);
  assert.equal((await s.send('/notebook new')).replies[0], 'Give the notebook a title: /notebook new <title>');
});

test('/notebook lists and switches', async () => {
  const s = await setup();
  assert.equal((await s.send('/notebook')).replies[0], 'No notebooks yet. Create one with /notebook new <title>.');
  await s.send('/notebook new One');
  await s.send('/notebook new Two');
  assert.equal(
    (await s.send('/notebook')).replies[0],
    '📚 Notebooks:\n• one: One\n• two: Two (current)\n\nSwitch with /notebook <slug>, or start one with /notebook new <title>.',
  );
  assert.equal((await s.send('/notebook one')).replies[0], '📓 Switched to One.');
  assert.equal((await s.send('/notebook one')).replies[0], 'One is already the current notebook.');
  assert.equal((await s.send('/notebook three')).replies[0], 'There\'s no notebook called "three". /notebook lists them.');
});

test('/chapter lists, opens and finishes; notes then carry the notebook and chapter; the last one completes it', async () => {
  const s = await setup();
  assert.match((await s.send('/chapter')).replies[0]!, /^No current notebook/);
  await s.send('/notebook new Book');
  assert.equal((await s.send('/chapter')).replies[0], 'Book has no chapters yet. Ask Cornellius to set up its material.');
  await s.setChapters(2);
  assert.equal((await s.send('/chapter 2')).replies[0], '📖 Chapter 2. Part 2 is now the active chapter.');
  assert.equal((await s.send('/chapter')).replies[0], '📖 Book:\n⬜ 1. Part 1\n📖 2. Part 2  ← active\n\nOpen one with /chapter <n>; finish the active one with /chapter done.');
  await s.send('- a concept in chapter 2');
  const [concept] = await s.db.select().from(notes).where(eq(notes.type, 'concept'));
  const [nb] = await s.db.select().from(notebooks);
  assert.deepEqual([concept!.notebookId, concept!.chapter], [nb!.id, 2]);

  assert.equal((await s.send('/chapter done')).replies[0], '✅ Chapter 2. Part 2 is done.');
  assert.equal((await s.send('/chapter done')).replies[0], 'Chapter 2 is already done.');
  await s.send('/chapter 1');
  assert.equal((await s.send('/chapter done')).replies[0], '✅ Chapter 1. Part 1 is done.\n🎉 That was the last one: Book is completed.');
  assert.equal((await s.db.select().from(notebooks))[0]!.status, 'completed');
  assert.equal((await s.send('/chapter 9')).replies[0], "There's no chapter 9 in Book. /chapter lists them.");
  assert.equal((await s.send('/chapter two')).replies[0], 'Use /chapter (list), /chapter <n> (open chapter n) or /chapter done.');
});

test('/questions lists open questions of the current notebook; /close closes one by reply', async () => {
  const s = await setup();
  assert.equal((await s.send('/questions')).replies[0], 'No open questions.');
  await s.send('/notebook new Book');
  const q1 = await s.send('?why is the log append-only');
  await s.send('?second question');
  assert.equal((await s.send('/questions')).replies[0], '❓ Open questions in Book (2):\n• why is the log append-only\n• second question');

  assert.equal((await s.send('/close')).replies[0], 'Send /close as a reply to the question you want to close.');
  const concept = await s.send('- not a question');
  assert.equal((await s.send('/close', concept.id)).replies[0], 'Send /close as a reply to the question you want to close.');
  assert.equal((await s.send('/close', q1.id)).replies[0], '✔️ Question closed.');
  assert.equal((await s.send('/close', q1.id)).replies[0], 'That question is already closed.');
  assert.equal((await s.send('/questions')).replies[0], '❓ Open questions in Book (1):\n• second question');

  // Command replies are bot messages; the /close reply links to the question
  const closed = await s.db.select().from(notes).where(eq(notes.body, '✔️ Question closed.'));
  const [question] = await s.db.select().from(notes).where(eq(notes.telegramMessageId, q1.id));
  assert.deepEqual([closed[0]!.type, closed[0]!.replyTo], ['bot_message', question!.id]);
});

test('/quiz and /stop answer until their steps exist; commands are never notes', async () => {
  const s = await setup();
  assert.equal((await s.send('/quiz')).replies[0], "Quizzes aren't available yet.");
  assert.equal((await s.send('/stop')).replies[0], 'No conversation is open.');
  const types = (await s.db.select({ type: notes.type }).from(notes).orderBy(asc(notes.id))).map((r) => r.type);
  assert.deepEqual(types, ['bot_message', 'bot_message']);
});
