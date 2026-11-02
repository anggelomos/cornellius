import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asc, eq } from 'drizzle-orm';
import { createCommands } from '../src/commands.ts';
import { createConversations, onboardingFirstQuestion, onboardingIntro, STOPPED_TEXT } from '../src/conversations.ts';
import { createCore } from '../src/core.ts';
import { createNotebooks } from '../src/notebooks.ts';
import { notebooks, notes } from '../src/schema.ts';
import { createStore } from '../src/store.ts';
import { createWaker, WAKE_FAILED_TEXT } from '../src/wake.ts';
import { fakeTelegram, manualClock, memLog, testDb, testReceiver, tmpStudyDir } from './helpers.ts';

/** A valid uuid for conversation n */
const cid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

let ids = 0;
async function setup(opts: { receiver?: Awaited<ReturnType<typeof testReceiver>>; start?: Date } = {}) {
  const { db } = await testDb();
  const store = createStore(db);
  const tg = fakeTelegram();
  const { log, lines } = memLog();
  const clock = manualClock(opts.start ?? new Date('2026-11-02T12:00:00Z'));
  const nbs = createNotebooks({ db, studyDir: tmpStudyDir(), log });
  const say = (text: string, replyTo?: number | null) => core.say(text, replyTo);
  const waker = createWaker({
    url: opts.receiver?.url,
    key: 'routine-key',
    log,
    sleep: async () => {},
    onGiveUp: async (p) => {
      if (p.event !== 'conversation_ended') await say(WAKE_FAILED_TEXT);
    },
  });
  let n = 0;
  const conversations = createConversations({ store, notebooks: nbs, waker, say, log, now: clock.now, schedule: clock.schedule, newId: () => cid(++n) });
  const commands = createCommands({ notebooks: nbs, store, say, log, onboarding: (nb) => conversations.startOnboarding(nb), stop: () => conversations.stop() });
  const core = createCore({
    store,
    telegram: tg.api,
    chatId: 42,
    log,
    conversationIdFor: (p) => conversations.idFor(p),
    currentConversationId: () => conversations.current(),
    afterSave: (note) => conversations.noteSaved(note),
    onCommand: commands.handle,
  });
  const send = async (text: string, replyTo: number | null = null) => {
    const id = 100 + ++ids;
    await core.handleUpdate({ kind: 'message', updateId: id, messageId: id, date: clock.now(), text, replyToMessageId: replyTo });
    return id;
  };
  const settle = async () => {
    await conversations.idle();
    await waker.idle();
  };
  const rows = () => db.select().from(notes).orderBy(asc(notes.id));
  return { db, store, tg, nbs, core, conversations, waker, clock, send, settle, rows, lines, say };
}

test('@ opens a conversation; the next messages join it and are forwarded; @foo and plain notes alone send nothing', async () => {
  const r = await testReceiver();
  try {
    const s = await setup({ receiver: r });
    await s.send('@foo is a handle');
    await s.send('- a quiet concept');
    await s.settle();
    assert.equal(r.got.length, 0);

    const concept = (await s.rows())[1]!;
    await s.send('?@ why is this', concept.telegramMessageId);
    await s.send('- and a follow-up concept');
    await s.send('/questions'); // commands aren't forwarded
    await s.core.handleUpdate({ kind: 'edited_message', updateId: 999, messageId: 104, editDate: s.clock.now(), text: '- edited follow-up' }); // nor edits
    await s.settle();

    assert.deepEqual(r.got.map((p) => [p.event, p.conversation_id, p.message?.type, p.message?.text]), [
      ['message', cid(1), 'question', 'why is this'],
      ['message', cid(1), 'concept', 'and a follow-up concept'],
    ]);
    assert.deepEqual(r.got[0]!.replied_to, { note_id: concept.id, type: 'concept', text: 'a quiet concept' });
    assert.equal(r.auth[0], 'Bearer routine-key');
    assert.deepEqual((await s.rows()).map((n) => n.conversationId), [null, null, cid(1), cid(1), cid(1)]); // the /questions reply carries it too
  } finally {
    r.close();
  }
});

test('the payload carries the notebook, its folder and the active chapter', async () => {
  const r = await testReceiver();
  try {
    const s = await setup({ receiver: r });
    const nb = await s.nbs.create('Designing Data-Intensive Applications');
    await s.db.update(notebooks).set({ activeChapter: 3, chapters: [{ n: 3, name: 'Storage and Retrieval', file: 'f', status: 'active', preOfferedAt: null, doneAt: null }] }).where(eq(notebooks.id, nb.id));
    await s.send('@ hello');
    await s.settle();
    const p = r.got.find((x) => x.event === 'message')!;
    assert.deepEqual(p.notebook, { slug: nb.slug, name: nb.title, folder: `${s.nbs.folder(nb.slug)}/` });
    assert.deepEqual(p.active_chapter, { n: 3, name: 'Storage and Retrieval' });
    assert.deepEqual(p.message, { note_id: (await s.rows())[0]!.id, type: 'note', text: 'hello' });
    assert.equal(p.sent_at, '2026-11-02T12:00:00.000Z');
  } finally {
    r.close();
  }
});

test('agent replies join the open conversation', async () => {
  const r = await testReceiver();
  try {
    const s = await setup({ receiver: r });
    await s.send('@');
    const mine = (await s.rows())[0]!;
    const { note } = await s.core.send('What do you need?', { type: 'agent_reply', replyToNoteId: mine.id, conversationId: s.conversations.current() });
    assert.deepEqual([mine.body, note!.conversationId, note!.replyTo], ['', cid(1), mine.id]);
  } finally {
    r.close();
  }
});

test('/stop ends the conversation with a reply and conversation_ended; the next @ starts a new one', async () => {
  const r = await testReceiver();
  try {
    const s = await setup({ receiver: r });
    await s.send('@ hi');
    await s.send('/stop');
    await s.send('not forwarded any more');
    await s.send('@ again');
    await s.settle();
    assert.deepEqual(r.got.map((p) => [p.event, p.conversation_id, p.reason ?? null]), [
      ['message', cid(1), null],
      ['conversation_ended', cid(1), 'stop'],
      ['message', cid(2), null],
    ]);
    const stopped = (await s.rows()).find((n) => n.body === STOPPED_TEXT)!;
    assert.deepEqual([stopped.type, stopped.conversationId], ['bot_message', cid(1)]);
    assert.equal(s.tg.calls.filter((c) => c.args[1] === 'No conversation is open.').length, 0);
    await s.send('/stop'); // ends the second conversation
    await s.send('/stop');
    assert.equal(s.tg.calls.filter((c) => c.args[1] === 'No conversation is open.').length, 1);
  } finally {
    r.close();
  }
});

test('60 minutes without a message of mine ends it; each message restarts the clock', async () => {
  const r = await testReceiver();
  try {
    const s = await setup({ receiver: r });
    await s.send('@ hi');
    s.clock.advance(59 * 60_000);
    await s.send('still here');
    s.clock.advance(59 * 60_000);
    assert.equal(s.conversations.current(), cid(1));
    s.clock.advance(60_000);
    await s.settle();
    assert.equal(s.conversations.current(), null);
    assert.deepEqual(r.got.at(-1)!.event, 'conversation_ended');
    assert.equal(r.got.at(-1)!.reason, 'idle');
  } finally {
    r.close();
  }
});

test('/notebook new opens an onboarding conversation: the intro and first question right away, then the agent; my answers are forwarded', async () => {
  const r = await testReceiver();
  try {
    const s = await setup({ receiver: r });
    await s.send('@ hi');
    await s.send('/notebook new Book');
    await s.send('? who is this?');
    await s.send('I want to learn databases');
    await s.settle();
    assert.deepEqual(r.got.map((p) => [p.event, p.conversation_id, p.notebook?.slug ?? null]), [
      ['message', cid(1), null],
      ['conversation_ended', cid(1), 'book'],
      ['onboarding', cid(2), 'book'],
      ['message', cid(2), 'book'],
      ['message', cid(2), 'book'],
    ]);
    assert.deepEqual(r.got[2]!.onboarding, { first_question: onboardingFirstQuestion('Book') });

    // What I see, in order: the confirmation, then the onboarding intro with its first question, inside the conversation
    const texts = s.tg.calls.filter((c) => c.method === 'sendMessage').map((c) => c.args[1] as string);
    const created = texts.findIndex((t) => t.startsWith('📓 Created Book'));
    assert.equal(texts[created + 1], onboardingIntro('Book'));
    assert.match(onboardingIntro('Book'), /^🧭 Quick onboarding for Book: .+\. Just reply here, no @ needed, or send \/stop to skip it\.\n\nFirst question: Why are you taking Book, and what do you want to get out of it\?$/s);
    const rows = await s.rows();
    const intro = rows.find((n) => n.body === onboardingIntro('Book'))!;
    assert.deepEqual([intro.type, intro.conversationId], ['bot_message', cid(2)]);
    assert.equal(rows.find((n) => n.body === 'who is this?')!.conversationId, cid(2)); // an answer, not a stray question
  } finally {
    r.close();
  }
});

test('a down receiver: 4 retries, then one Telegram error saved as bot_message; the note is still saved and reacted to', async () => {
  const r = await testReceiver();
  try {
    r.fail(503);
    const s = await setup({ receiver: r });
    await s.send('@ are you there');
    await s.settle();
    assert.equal(r.auth.length, 5);
    const rows = await s.rows();
    assert.deepEqual(rows.map((n) => [n.type, n.body]), [['note', 'are you there'], ['bot_message', WAKE_FAILED_TEXT]]);
    assert.equal(s.tg.calls.filter((c) => c.method === 'setMessageReaction').length, 1);
    assert.equal(s.tg.calls.filter((c) => c.method === 'sendMessage' && c.args[1] === WAKE_FAILED_TEXT).length, 1);

    // A failed conversation_ended is only logged
    await s.send('/stop');
    await s.settle();
    assert.equal(s.tg.calls.filter((c) => c.args[1] === WAKE_FAILED_TEXT).length, 1);
  } finally {
    r.close();
  }
});

test('a restart resumes a conversation under 60 minutes old, but not a stopped or stale one', async () => {
  const r = await testReceiver();
  try {
    const s = await setup({ receiver: r });
    await s.send('@ hi');
    s.clock.advance(20 * 60_000);
    await s.send('more');
    s.conversations.pause();

    // A new process 30 minutes later
    const later = await setup({ receiver: r, start: new Date(s.clock.now().getTime() + 30 * 60_000) });
    // The fresh setup truncated the tables, so put the conversation back as the old process left it
    await later.db.insert(notes).values([
      { type: 'note', body: 'hi', conversationId: cid(1), createdAt: new Date('2026-11-02T12:00:00Z') },
      { type: 'note', body: 'more', conversationId: cid(1), createdAt: new Date('2026-11-02T12:20:00Z') },
      { type: 'agent_reply', body: 'sure', conversationId: cid(1), createdAt: new Date('2026-11-02T12:25:00Z') },
    ]);
    assert.equal(await later.conversations.resume(), cid(1));
    await later.send('back after the restart');
    assert.equal((await later.rows()).at(-1)!.conversationId, cid(1));
    later.clock.advance(60 * 60_000);
    await later.settle();
    assert.equal(later.conversations.current(), null);

    const stale = await setup({ receiver: r, start: new Date('2026-11-02T13:30:00Z') });
    await stale.db.insert(notes).values({ type: 'note', body: 'old', conversationId: cid(9), createdAt: new Date('2026-11-02T12:20:00Z') });
    assert.equal(await stale.conversations.resume(), null);

    const stopped = await setup({ receiver: r, start: new Date('2026-11-02T12:30:00Z') });
    await stopped.db.insert(notes).values([
      { type: 'note', body: 'hi', conversationId: cid(5), createdAt: new Date('2026-11-02T12:20:00Z') },
      { type: 'bot_message', body: STOPPED_TEXT, conversationId: cid(5), createdAt: new Date('2026-11-02T12:21:00Z') },
    ]);
    assert.equal(await stopped.conversations.resume(), null);
  } finally {
    r.close();
  }
});

test('quiz events carry the open conversation id and the quiz', async () => {
  const r = await testReceiver();
  try {
    const s = await setup({ receiver: r });
    await s.conversations.event('create_pre_chapter_quiz', { chapter: 2, kind: 'pre' });
    await s.send('@ hi');
    await s.conversations.event('create_post_chapter_quiz', { chapter: 2, kind: 'post' });
    await s.settle();
    assert.deepEqual(r.got.map((p) => [p.event, p.conversation_id, p.quiz?.kind ?? null]), [
      ['create_pre_chapter_quiz', null, 'pre'],
      ['message', cid(1), null],
      ['create_post_chapter_quiz', cid(1), 'post'],
    ]);
  } finally {
    r.close();
  }
});
