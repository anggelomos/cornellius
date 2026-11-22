import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asc } from 'drizzle-orm';
import { createCommands } from '../src/commands.ts';
import { createConversations, STOPPED_TEXT } from '../src/conversations.ts';
import { createCore, HELP_TEXT } from '../src/core.ts';
import { HELP_TITLE, helpText, unknownCommandText } from '../src/help.ts';
import { createNotebooks } from '../src/notebooks.ts';
import { COMMAND_DESCRIPTIONS, COMMANDS, commandMenu } from '../src/parse.ts';
import { notes } from '../src/schema.ts';
import { createStore } from '../src/store.ts';
import { createWaker } from '../src/wake.ts';
import { fakeTelegram, manualClock, memLog, testDb, testReceiver, tmpStudyDir } from './helpers.ts';

const cid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

let ids = 0;
async function setup(opts: { receiver: Awaited<ReturnType<typeof testReceiver>>; start?: Date; keepDb?: boolean }) {
  const { db } = await testDb();
  const store = createStore(db);
  const tg = fakeTelegram();
  const { log } = memLog();
  const clock = manualClock(opts.start ?? new Date('2026-11-14T12:00:00Z'));
  const nbs = createNotebooks({ db, studyDir: tmpStudyDir(), log });
  const say = (text: string, replyTo?: number | null) => core.say(text, replyTo);
  const waker = createWaker({ url: opts.receiver.url, key: 'k', log, sleep: async () => {} });
  let n = 0;
  const conversations = createConversations({ store, notebooks: nbs, waker, say, log, now: clock.now, schedule: clock.schedule, newId: () => cid(++n) });
  const commands = createCommands({
    notebooks: nbs,
    store,
    say,
    log,
    stop: () => conversations.stop(),
    help: async () => {
      await conversations.openHelp();
      await say(helpText());
      await conversations.helpEvent();
    },
  });
  const core = createCore({
    store,
    telegram: tg.api,
    chatId: 42,
    log,
    conversationIdFor: (p) => conversations.idFor(p),
    currentConversationId: () => conversations.current(),
    conversationNotebook: (id) => conversations.notebookOf(id),
    isHelpConversation: (id) => conversations.isHelp(id),
    afterSave: (note) => conversations.noteSaved(note),
    onCommand: commands.handle,
  });
  const texts = () => tg.calls.filter((c) => c.method === 'sendMessage').map((c) => c.args[1] as string);
  const send = async (text: string) => {
    const before = texts().length;
    const id = 100 + ++ids;
    await core.handleUpdate({ kind: 'message', updateId: id, messageId: id, date: clock.now(), text, replyToMessageId: null });
    return { id, replies: texts().slice(before) };
  };
  const settle = async () => {
    await conversations.idle();
    await waker.idle();
  };
  const rows = () => db.select().from(notes).orderBy(asc(notes.id));
  const byBody = async (body: string) => (await rows()).find((r) => r.body === body)!;
  return { db, nbs, core, conversations, clock, send, settle, rows, byBody, texts };
}

test('the help text: a few lines on how it works, every command with its menu description, and help mode', () => {
  const text = helpText();
  const lines = text.split('\n');
  assert.equal(lines[0], HELP_TITLE);
  for (const c of COMMANDS) assert.ok(lines.includes(`/${c} — ${COMMAND_DESCRIPTIONS[c]}`), c);
  assert.ok(lines.length <= COMMANDS.length + 9, `${lines.length} lines`);
  assert.match(text, /chat de Grok/);
  assert.match(text, /@ para preguntarle al tutor/);
  assert.match(text, /«título -: texto» \(o «título :- texto»\) le pone título a la nota/);
  assert.match(text, /quiz/);
  assert.match(text, /Modo ayuda: .*sin @\. \/stop para salir\.$/);
  assert.ok(text.length < 4096);
  // The unknown-command reply lists the same commands and points to /help
  assert.equal(HELP_TEXT, unknownCommandText());
  assert.match(HELP_TEXT, new RegExp(COMMANDS.map((c) => `/${c}`).join(', ')));
  assert.ok(commandMenu().some((c) => c.command === 'help'));
});

test('/help: the text in a new help conversation, the help event, then plain messages reach the agent in help mode', async () => {
  const r = await testReceiver();
  try {
    const s = await setup({ receiver: r });
    const book = await s.nbs.create('Book');
    assert.deepEqual((await s.send('/help')).replies, [helpText()]);
    const intro = await s.byBody(helpText());
    assert.deepEqual([intro.type, intro.conversationId], ['bot_message', cid(1)]);

    // Plain text and a would-be question: kept word for word as plain notes, outside the notebook
    await s.send('¿cómo creo un cuaderno?');
    await s.send('? y los quizzes cuándo salen');
    await s.settle();
    for (const body of ['¿cómo creo un cuaderno?', '? y los quizzes cuándo salen']) {
      const note = await s.byBody(body);
      assert.deepEqual([note.type, note.notebookId, note.chapter, note.status, note.title, note.conversationId], ['note', null, null, null, null, cid(1)]);
    }
    assert.equal((await s.send('/questions')).replies[0], 'No open questions in Book.');

    assert.deepEqual(r.got.map((p) => [p.event, p.conversation_id, p.mode ?? null, p.message?.text ?? null]), [
      ['help', cid(1), 'help', null],
      ['message', cid(1), 'help', '¿cómo creo un cuaderno?'],
      ['message', cid(1), 'help', '? y los quizzes cuándo salen'],
    ]);
    assert.equal(r.got[0]!.notebook?.slug, 'book'); // context only

    // /stop ends help mode; later plain notes are study notes again and reach no one
    assert.deepEqual((await s.send('/stop')).replies, [STOPPED_TEXT]);
    await s.send('- un concepto normal');
    await s.settle();
    assert.deepEqual([r.got.at(-1)!.event, r.got.at(-1)!.mode, r.got.at(-1)!.reason], ['conversation_ended', 'help', 'stop']);
    assert.equal(r.got.length, 4);
    const concept = await s.byBody('un concepto normal');
    assert.deepEqual([concept.type, concept.notebookId, concept.conversationId], ['concept', book.id, null]);
  } finally {
    r.close();
  }
});

test('/help ends an open conversation first; @ messages inside help mode stay help', async () => {
  const r = await testReceiver();
  try {
    const s = await setup({ receiver: r });
    await s.send('@ una duda del capítulo');
    await s.send('/help');
    await s.send('@ cómo cierro una pregunta');
    await s.settle();
    assert.deepEqual(r.got.map((p) => [p.event, p.conversation_id, p.mode ?? null, p.reason ?? null]), [
      ['message', cid(1), null, null],
      ['conversation_ended', cid(1), null, 'new_conversation'],
      ['help', cid(2), 'help', null],
      ['message', cid(2), 'help', null],
    ]);
    assert.equal((await s.byBody('@ cómo cierro una pregunta')).type, 'note');
  } finally {
    r.close();
  }
});

test('editing a help-mode message only changes its text', async () => {
  const r = await testReceiver();
  try {
    const s = await setup({ receiver: r });
    await s.send('/help');
    const { id } = await s.send('como funciona el quiz');
    await s.core.handleUpdate({ kind: 'edited_message', updateId: 5000, messageId: id, editDate: s.clock.now(), text: '? cómo funciona el quiz' });
    const note = (await s.rows()).find((n) => n.telegramMessageId === id)!;
    assert.deepEqual([note.type, note.body, note.status, note.notebookId], ['note', '? cómo funciona el quiz', null, null]);
  } finally {
    r.close();
  }
});

test('the idle timeout ends help mode; a restart within the hour resumes it as help', async () => {
  const r = await testReceiver();
  try {
    const s = await setup({ receiver: r });
    await s.nbs.create('Book');
    await s.send('/help');
    await s.send('primera pregunta');
    await s.settle();
    s.conversations.pause();

    // A new process 10 minutes later: the conversation is recognised as help by its first message
    const saved = await s.rows();
    const later = await setup({ receiver: r, start: new Date('2026-11-14T12:10:00Z') });
    await later.nbs.create('Book');
    await later.db.insert(notes).values(saved.map(({ id: _id, ...n }) => ({ ...n, notebookId: null })));
    assert.equal(await later.conversations.resume(), cid(1));
    assert.equal(await later.conversations.isHelp(cid(1)), true);
    await later.send('segunda pregunta');
    await later.settle();
    const second = await later.byBody('segunda pregunta');
    assert.deepEqual([second.type, second.notebookId, second.conversationId], ['note', null, cid(1)]);
    assert.deepEqual([r.got.at(-1)!.event, r.got.at(-1)!.mode], ['message', 'help']);

    later.clock.advance(60 * 60_000);
    await later.settle();
    assert.deepEqual([r.got.at(-1)!.event, r.got.at(-1)!.mode, r.got.at(-1)!.reason], ['conversation_ended', 'help', 'idle']);
    assert.equal(later.conversations.current(), null);
  } finally {
    r.close();
  }
});
