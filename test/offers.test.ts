import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eq } from 'drizzle-orm';
import { createCommands } from '../src/commands.ts';
import { createConversations } from '../src/conversations.ts';
import { createCore } from '../src/core.ts';
import { createNotebooks } from '../src/notebooks.ts';
import { createOffers, offerData, offerText, parseOfferData } from '../src/offers.ts';
import { notebooks, notes, quizzes, type Chapter } from '../src/schema.ts';
import { createStore } from '../src/store.ts';
import { createWaker } from '../src/wake.ts';
import { fakeTelegram, memLog, testDb, testReceiver, tmpStudyDir } from './helpers.ts';

const chapters = (count: number): Chapter[] =>
  Array.from({ length: count }, (_, i) => ({ n: i + 1, name: `Part ${i + 1}`, file: `f${i + 1}`, status: 'todo', preOfferedAt: null, doneAt: null }));

let ids = 0;
/** The whole service minus HTTP: commands, core, offers, conversations and a waker posting to the test receiver */
async function setup(opts: { failSend?: boolean } = {}) {
  const receiver = await testReceiver();
  const { db } = await testDb();
  const store = createStore(db);
  const tg = fakeTelegram(opts);
  const { log, lines } = memLog();
  const say = (text: string, replyTo?: number | null) => core.say(text, replyTo);
  const nbs = createNotebooks({
    db,
    studyDir: tmpStudyDir(),
    log,
    events: { chapterOpened: (nb, c, first) => offers.chapterOpened(nb, c, first), chapterDone: (nb, c) => offers.chapterDone(nb, c) },
  });
  const waker = createWaker({ url: receiver.url, key: 'k', log, sleep: async () => {} });
  const conversations = createConversations({ store, notebooks: nbs, waker, say, log });
  const commands = createCommands({ notebooks: nbs, store, say, log, quiz: (a) => offers.quizCommand(a), stop: () => conversations.stop() });
  const core = createCore({
    store,
    telegram: tg.api,
    chatId: 42,
    log,
    conversationIdFor: (p) => conversations.idFor(p),
    currentConversationId: () => conversations.current(),
    afterSave: (n) => conversations.noteSaved(n),
    onCommand: commands.handle,
    onCallback: (u) => offers.handleCallback(u),
  });
  const offers = createOffers({ notebooks: nbs, store, core, telegram: tg.api, conversations, chatId: 42, log });

  const sent = () => tg.calls.filter((c) => c.method === 'sendMessage');
  const send = async (text: string) => {
    const id = 500 + ++ids;
    await core.handleUpdate({ kind: 'message', updateId: id, messageId: id, date: new Date(), text, replyToMessageId: null });
  };
  /** Taps a button on the last message that had buttons */
  const tap = async (answer: 'Yes' | 'No', messageId?: number) => {
    const offer = [...sent()].reverse().find((c) => (c.args[2] as { buttons?: unknown[] })?.buttons)!;
    const buttons = (offer.args[2] as { buttons: { text: string; callbackData: string }[] }).buttons;
    const id = messageId ?? 1000 + sent().indexOf(offer);
    await core.handleUpdate({ kind: 'callback_query', updateId: 9000 + ++ids, callbackQueryId: `cb${ids}`, data: buttons.find((b) => b.text === answer)!.callbackData, messageId: id });
    return id;
  };
  /** A tap with any button data, e.g. from an old or foreign message */
  const rawTap = async (data: string, messageId: number | null) => {
    await core.handleUpdate({ kind: 'callback_query', updateId: 9000 + ++ids, callbackQueryId: `cb${ids}`, data, messageId });
  };
  const book = async (title = 'Book', count = 3) => {
    const nb = await nbs.create(title);
    await db.update(notebooks).set({ chapters: chapters(count) }).where(eq(notebooks.id, nb.id));
    return nb;
  };
  const settle = async () => {
    await conversations.idle();
    await waker.idle();
  };
  return { db, tg, nbs, receiver, lines, send, tap, rawTap, book, sent, settle, close: () => receiver.close() };
}

test('offer button data round-trips', () => {
  assert.equal(offerData('pre', 7, 12, 'yes'), 'q:pre:7:12:yes');
  assert.deepEqual(parseOfferData('q:post:7:12:no'), { kind: 'post', notebookId: 7, chapter: 12, yes: false });
  assert.equal(parseOfferData('q:mid:7:12:yes'), null);
  assert.equal(parseOfferData('nonsense'), null);
});

test('opening a chapter for the first time: the reply, then a pre-quiz offer with Yes and No; only once per chapter', async () => {
  const s = await setup();
  try {
    const nb = await s.book();
    await s.send('/chapter 2');
    const [reply, offer] = s.sent().slice(-2);
    assert.equal(reply!.args[1], '📖 Chapter 2. Part 2 is now the active chapter.');
    assert.equal(offer!.args[1], offerText('pre', chapters(2)[1]!));
    assert.deepEqual((offer!.args[2] as { buttons: unknown }).buttons, [
      { text: 'Yes', callbackData: `q:pre:${nb.id}:2:yes` },
      { text: 'No', callbackData: `q:pre:${nb.id}:2:no` },
    ]);
    const [row] = await s.db.select().from(notebooks);
    assert.ok(row!.chapters[1]!.preOfferedAt);

    await s.send('/chapter 2');
    await s.send('/chapter 1');
    await s.send('/chapter 2');
    assert.equal(s.sent().filter((c) => (c.args[1] as string).startsWith('📝 Pre-quiz for chapter 2')).length, 1);
    assert.equal(s.sent().filter((c) => (c.args[1] as string).startsWith('📝 Pre-quiz for chapter 1')).length, 1);
  } finally {
    s.close();
  }
});

test('Yes: the tap is answered, the offer shows the choice without buttons, and the agent gets create_pre_chapter_quiz', async () => {
  const s = await setup();
  try {
    const nb = await s.book();
    await s.send('/chapter 1');
    const messageId = await s.tap('Yes');
    await s.settle();
    assert.deepEqual(s.tg.calls.find((c) => c.method === 'answerCallbackQuery')!.args.slice(1), ['Asking Cornellius for the quiz…']);
    const edit = s.tg.calls.find((c) => c.method === 'editMessageText')!;
    assert.equal(edit.args[1], messageId);
    assert.match(edit.args[2] as string, /^📝 Pre-quiz for chapter 1\. Part 1\?.*\n\n✅ Yes: Cornellius is writing it; the link comes here\.$/s);
    const [stored] = await s.db.select().from(notes).where(eq(notes.telegramMessageId, messageId));
    assert.equal(stored!.body, edit.args[2]);
    assert.ok(stored!.editedAt);
    assert.deepEqual(s.receiver.got.map((p) => [p.event, p.quiz, p.notebook?.slug, p.active_chapter?.n]), [['create_pre_chapter_quiz', { chapter: 1, kind: 'pre' }, nb.slug, 1]]);
  } finally {
    s.close();
  }
});

test('No: skipped, nothing reaches the agent', async () => {
  const s = await setup();
  try {
    await s.book();
    await s.send('/chapter 1');
    await s.tap('No');
    await s.settle();
    assert.match(s.tg.calls.find((c) => c.method === 'editMessageText')!.args[2] as string, /➖ No, skipped\.$/);
    assert.equal(s.receiver.got.length, 0);
  } finally {
    s.close();
  }
});

test('a repeated or stale tap is answered without errors and sends nothing more', async () => {
  const s = await setup();
  try {
    const nb = await s.book();
    await s.send('/chapter 1');
    const id = await s.tap('Yes');
    await s.tap('Yes', id);
    await s.tap('No', id);
    await s.rawTap('garbage', 1234);
    await s.rawTap(`q:pre:${nb.id}:1:yes`, null); // a tap Telegram sent without its message
    await s.rawTap(`q:pre:${nb.id + 99}:1:yes`, 4321); // a notebook that's gone
    await s.settle();
    assert.equal(s.receiver.got.length, 1);
    assert.deepEqual(s.tg.calls.filter((c) => c.method === 'answerCallbackQuery').map((c) => c.args[1]), [
      'Asking Cornellius for the quiz…',
      'Already answered.',
      'Already answered.',
      'This button no longer does anything.',
      'This button no longer does anything.',
      'That notebook is gone.',
    ]);
    assert.equal(s.tg.calls.filter((c) => c.method === 'editMessageText').length, 1);
    assert.ok(!s.lines.some((l) => l.level === 'error'));
  } finally {
    s.close();
  }
});

test('finishing a chapter: the reply, then a post-quiz offer; the last one also completes the notebook', async () => {
  const s = await setup();
  try {
    await s.book('Book', 2);
    await s.send('/chapter 1');
    await s.send('/chapter done');
    const [reply, offer] = s.sent().slice(-2);
    assert.equal(reply!.args[1], '✅ Chapter 1. Part 1 is done.');
    assert.equal(offer!.args[1], offerText('post', chapters(1)[0]!));
    await s.tap('Yes');
    await s.send('/chapter 2');
    await s.send('/chapter done');
    const [last, lastOffer] = s.sent().slice(-2);
    assert.equal(last!.args[1], '✅ Chapter 2. Part 2 is done.\n🎉 That was the last one: Book is completed.');
    assert.match(lastOffer!.args[1] as string, /^📝 Post-quiz for chapter 2/);
    await s.settle();
    assert.deepEqual(s.receiver.got.map((p) => [p.event, p.quiz?.chapter]), [['create_post_chapter_quiz', 1]]);
  } finally {
    s.close();
  }
});

test('Yes on an offer from another notebook asks for that notebook\'s quiz', async () => {
  const s = await setup();
  try {
    const first = await s.book('First');
    await s.send('/chapter 1');
    await s.book('Second');
    await s.tap('Yes');
    await s.settle();
    assert.equal(s.receiver.got[0]!.notebook!.slug, first.slug);
  } finally {
    s.close();
  }
});

test('/quiz: pre when the chapter has no quiz yet, post after; explicit kinds; and what to set first', async () => {
  const s = await setup();
  try {
    await s.send('/quiz');
    assert.match(s.sent().at(-1)!.args[1] as string, /^No current notebook/);
    const nb = await s.book();
    await s.send('/quiz');
    assert.equal(s.sent().at(-1)!.args[1], 'No active chapter. Set one with /chapter <n>.');
    await s.send('/chapter 3');
    await s.send('/quiz');
    assert.equal(s.sent().at(-1)!.args[1], '📝 Asking Cornellius for a pre-quiz on chapter 3. Part 3; the link comes here.');
    await s.db.insert(quizzes).values({ notebookId: nb.id, chapter: 3, kind: 'pre' });
    await s.send('/quiz');
    await s.send('/quiz pre');
    await s.send('/quiz sideways');
    assert.equal(s.sent().at(-1)!.args[1], 'Use /quiz, /quiz pre or /quiz post.');
    await s.settle();
    assert.deepEqual(s.receiver.got.map((p) => [p.event, p.quiz?.chapter]), [
      ['create_pre_chapter_quiz', 3],
      ['create_post_chapter_quiz', 3],
      ['create_pre_chapter_quiz', 3],
    ]);
  } finally {
    s.close();
  }
});

test('an offer that fails to send is not marked, so the chapter offers it again', async () => {
  const s = await setup({ failSend: true });
  try {
    await s.book();
    await s.send('/chapter 1');
    const [row] = await s.db.select().from(notebooks);
    assert.equal(row!.chapters[0]!.preOfferedAt, null);
    assert.ok(s.lines.some((l) => l.msg === 'quiz offer not sent'));
  } finally {
    s.close();
  }
});
