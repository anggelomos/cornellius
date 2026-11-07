import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { asc, eq, sql } from 'drizzle-orm';
import { createCommands } from '../src/commands.ts';
import { createConversations, STOPPED_TEXT } from '../src/conversations.ts';
import { createCore } from '../src/core.ts';
import { createNotebooks } from '../src/notebooks.ts';
import {
  createOnboarding,
  FIRST_QUESTION,
  introText,
  materialData,
  materialPrompt,
  NOT_YET_CHOICE,
  parseMaterialData,
  YES_CHOICE,
  currentNumbering,
} from '../src/onboarding.ts';
import { notebooks, notes } from '../src/schema.ts';
import { createStore } from '../src/store.ts';
import { GLOBAL_AGENTS, notebookAgents, progressFile, STUDENT_PROFILE } from '../src/study-files.ts';
import type { InlineButton } from '../src/telegram.ts';
import { createWaker } from '../src/wake.ts';
import { fakeTelegram, manualClock, memLog, testDb, testReceiver, tmpStudyDir } from './helpers.ts';

const cid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CONCEPTS = ['replication', 'partitioning', 'transactions', 'consensus', 'stream processing'];

let ids = 0;
async function setup(opts: { receiver: Awaited<ReturnType<typeof testReceiver>>; start?: Date; studyDir?: string }) {
  const { db } = await testDb();
  const store = createStore(db);
  const tg = fakeTelegram();
  const { log } = memLog();
  const clock = manualClock(opts.start ?? new Date('2026-11-07T12:00:00Z'));
  const studyDir = opts.studyDir ?? tmpStudyDir();
  const nbs = createNotebooks({ db, studyDir, log, now: clock.now });
  const say = (text: string, replyTo?: number | null) => core.say(text, replyTo);
  const waker = createWaker({ url: opts.receiver.url, key: 'k', log, sleep: async () => {} });
  let n = 0;
  const conversations = createConversations({
    store,
    notebooks: nbs,
    waker,
    say,
    log,
    now: clock.now,
    schedule: clock.schedule,
    newId: () => cid(++n),
    onboarding: { info: (i, p) => onboarding.hooks.info(i, p), ended: (i, r) => onboarding.hooks.ended(i, r), notebookFor: (c) => onboarding.hooks.notebookFor(c) },
  });
  const commands = createCommands({
    notebooks: nbs,
    store,
    say,
    log,
    notebookCreated: (nb) => onboarding.materialRequest(nb),
    onboarding: () => onboarding.command(),
    stop: () => conversations.stop(),
  });
  const core = createCore({
    store,
    telegram: tg.api,
    chatId: 42,
    log,
    conversationIdFor: (p) => conversations.idFor(p),
    currentConversationId: () => conversations.current(),
    conversationNotebook: (id) => conversations.notebookOf(id),
    afterSave: (note) => conversations.noteSaved(note),
    onCommand: commands.handle,
    onCallback: (u) => onboarding.handleCallback(u),
  });
  const onboarding = createOnboarding({ notebooks: nbs, conversations, core, telegram: tg.api, chatId: 42, log, now: clock.now });

  const sent = () => tg.calls.filter((c) => c.method === 'sendMessage');
  const texts = () => sent().map((c) => c.args[1] as string);
  /** Sends a message and returns the bot's replies to it */
  const send = async (text: string) => {
    const before = texts().length;
    const id = 100 + ++ids;
    await core.handleUpdate({ kind: 'message', updateId: id, messageId: id, date: clock.now(), text, replyToMessageId: null });
    return texts().slice(before);
  };
  /** A material request message (the latest by default): its Telegram id (the fake's, 1000 up) and its buttons */
  const request = (title?: string) => {
    const i = sent().findLastIndex((c) => (c.args[1] as string).startsWith(`📚 Next, the material for ${title ?? ''}`));
    return { messageId: 1000 + i, buttons: (sent()[i]!.args[2] as { buttons?: InlineButton[] }).buttons! };
  };
  /** Taps Yes or No on a material request; returns the toast, the edits and the bot's messages */
  const tap = async (answer: 'Yes' | 'No', title?: string) => {
    const { messageId, buttons } = request(title);
    const before = tg.calls.length;
    await core.handleUpdate({ kind: 'callback_query', updateId: 9000 + ++ids, callbackQueryId: `cb${ids}`, data: buttons.find((b) => b.text === answer)!.callbackData, messageId });
    const after = tg.calls.slice(before);
    return {
      toast: after.find((c) => c.method === 'answerCallbackQuery')?.args[1],
      edits: after.filter((c) => c.method === 'editMessageText').map((c) => c.args[2] as string),
      replies: after.filter((c) => c.method === 'sendMessage').map((c) => c.args[1] as string),
    };
  };
  /** Writes chapter files and chapters.json, as the agent does */
  const writeMaterial = (slug: string, chapters = 3) => {
    const dir = path.join(studyDir, 'notebooks', slug, 'material');
    const list = Array.from({ length: chapters }, (_, i) => ({ n: i + 1, name: `Part ${i + 1}`, file: `chapters/0${i + 1}-part.md`, summary: `Main ideas of part ${i + 1}.` }));
    for (const c of list) fs.writeFileSync(path.join(dir, c.file), `# ${c.name}\ntext\n`);
    fs.writeFileSync(path.join(dir, 'chapters.json'), JSON.stringify(list));
  };
  const settle = async () => {
    await conversations.idle();
    await waker.idle();
  };
  const state = async (slug = 'book') => (await nbs.bySlug(slug))!.onboarding!;
  const rows = () => db.select().from(notes).orderBy(asc(notes.id));
  return { db, nbs, tg, clock, studyDir, conversations, onboarding, send, tap, request, writeMaterial, settle, state, rows, texts };
}

test('material button data round-trips', () => {
  assert.deepEqual(parseMaterialData(materialData(7, 'yes')), { notebookId: 7, yes: true });
  assert.deepEqual(parseMaterialData(materialData(7, 'no')), { notebookId: 7, yes: false });
  assert.equal(parseMaterialData('q:pre:1:2:yes'), null);
});

test('/notebook new: the skeleton, then a material request with Yes and No; nothing reaches the agent and plain notes stay notes', async () => {
  const r = await testReceiver();
  try {
    const s = await setup({ receiver: r });
    const replies = await s.send('/notebook new Book');
    assert.equal(replies.length, 2);
    assert.match(replies[0]!, /^📓 Created Book \(book\)/);
    assert.equal(replies[1], materialPrompt({ title: 'Book', slug: 'book' }));
    assert.match(replies[1]!, /own Grok chat, not here, and say it's for the notebook "book"\..*\n\nIs the material ready\?$/s);
    const nb = (await s.nbs.bySlug('book'))!;
    assert.deepEqual(s.request().buttons.map((b) => [b.text, b.callbackData]), [['Yes', `m:${nb.id}:yes`], ['No', `m:${nb.id}:no`]]);
    assert.deepEqual(await s.state(), { stage: 'waiting_material', material: null, lastQuestion: null, conversationIds: [], startedAt: null, doneAt: null, questionSet: 2 });

    const progress = fs.readFileSync(path.join(s.studyDir, 'notebooks', 'book', 'progress.md'), 'utf8');
    assert.equal(progress, progressFile('Book'));
    assert.match(progress, /^## Why I'm taking it {8}\(instructor POV/m);
    assert.doesNotMatch(progress, /Goals and starting point/);
    assert.equal(fs.readFileSync(path.join(s.studyDir, 'notebooks', 'book', 'AGENTS.md'), 'utf8'), notebookAgents('Book', 'book'));
    assert.equal(fs.readFileSync(path.join(s.studyDir, 'AGENTS.md'), 'utf8'), GLOBAL_AGENTS);
    assert.equal(fs.readFileSync(path.join(s.studyDir, 'student-profile.md'), 'utf8'), STUDENT_PROFILE);

    await s.send('I want to learn databases');
    await s.settle();
    assert.equal(r.got.length, 0);
    assert.equal(s.conversations.current(), null);
  } finally {
    r.close();
  }
});

test('No leaves it pending without buttons; Yes before the material is processed says why and keeps the buttons; nothing wakes the agent', async () => {
  const r = await testReceiver();
  try {
    const s = await setup({ receiver: r });
    await s.send('/notebook new Book');
    const no = await s.tap('No');
    assert.equal(no.toast, 'OK, later.');
    assert.deepEqual(no.edits, [`${materialPrompt({ title: 'Book', slug: 'book' })}\n\n${NOT_YET_CHOICE}`]);
    assert.equal((await s.state()).stage, 'waiting_material');

    // Yes (a stale tap, or /onboarding) with nothing processed yet
    const yes = await s.tap('Yes');
    assert.equal(yes.toast, 'Checking the material…');
    assert.deepEqual(yes.edits, []);
    assert.equal(yes.replies.length, 1);
    assert.match(yes.replies[0]!, /^⏳ The material for Book isn't ready yet: Cornellius hasn't marked the material as processed yet\.\n.*tap Yes again or send \/onboarding\.$/s);
    assert.match((await s.send('/onboarding'))[0]!, /isn't ready yet: Cornellius hasn't marked/);

    // Chapters written and recorded, then a chapter file goes missing
    s.writeMaterial('book');
    await s.onboarding.materialReady('book', CONCEPTS);
    fs.rmSync(path.join(s.studyDir, 'notebooks', 'book', 'material', 'chapters', '02-part.md'));
    assert.match((await s.tap('Yes')).replies[0]!, /isn't ready yet: Chapter 2's file \(chapters\/02-part\.md\) is missing or empty\./);

    await s.settle();
    assert.equal(r.got.length, 0);
    assert.equal(s.conversations.current(), null);
    assert.equal((await s.state()).stage, 'waiting_material');
  } finally {
    r.close();
  }
});

test('material_ready syncs the chapters and refuses until they and their files are there, with 5–10 concepts and a summary per chapter', async () => {
  const r = await testReceiver();
  try {
    const s = await setup({ receiver: r });
    await s.send('/notebook new Book');
    await assert.rejects(s.onboarding.materialReady('book', CONCEPTS), /No .*chapters\.json yet/);
    fs.writeFileSync(path.join(s.studyDir, 'notebooks', 'book', 'material', 'chapters.json'), '[]');
    await assert.rejects(s.onboarding.materialReady('book', CONCEPTS), /There are no chapters synced yet/);
    fs.writeFileSync(path.join(s.studyDir, 'notebooks', 'book', 'material', 'chapters.json'), JSON.stringify([{ n: 1, name: 'One', file: 'chapters/01-one.md' }]));
    await assert.rejects(s.onboarding.materialReady('book', CONCEPTS), /needs a summary for every chapter .*missing for 1\./);
    fs.writeFileSync(path.join(s.studyDir, 'notebooks', 'book', 'material', 'chapters.json'), JSON.stringify([{ n: 1, name: 'One', file: 'chapters/01-one.md', summary: 'x'.repeat(501) }]));
    await assert.rejects(s.onboarding.materialReady('book', CONCEPTS), /chapter 1: the summary has 501 characters; the most is 500, spaces included/);
    fs.writeFileSync(path.join(s.studyDir, 'notebooks', 'book', 'material', 'chapters.json'), JSON.stringify([{ n: 1, name: 'One', file: 'chapters/01-one.md', summary: 'One.' }]));
    await assert.rejects(s.onboarding.materialReady('book', CONCEPTS), /Chapter 1's file .* is missing or empty/);
    await assert.rejects(s.onboarding.materialReady('book', ['a', 'b', 'c', ' a ']), /Give 5–10 distinct key concepts/);
    assert.equal((await s.state()).material, null);

    s.writeMaterial('book', 2);
    const nb = await s.onboarding.materialReady(undefined, [...CONCEPTS, ' consensus ']);
    assert.equal(nb.chapters.length, 2);
    assert.deepEqual(nb.onboarding!.material, { readyAt: '2026-11-07T12:00:00.000Z', concepts: CONCEPTS });
    assert.equal(nb.onboarding!.stage, 'waiting_material');
    await s.settle();
    assert.equal(r.got.length, 0); // processing the material never wakes the agent through Telegram
  } finally {
    r.close();
  }
});

test('Yes with the material ready: intro and Q1 in a new conversation, then the onboarding event; repeated taps never start it twice', async () => {
  const r = await testReceiver();
  try {
    const s = await setup({ receiver: r });
    await s.send('@ hi'); // an open conversation is ended for the onboarding
    await s.send('/notebook new Book');
    s.writeMaterial('book');
    await s.onboarding.materialReady('book', CONCEPTS);

    const yes = await s.tap('Yes');
    assert.deepEqual(yes.edits, [`${materialPrompt({ title: 'Book', slug: 'book' })}\n\n${YES_CHOICE}`]);
    assert.deepEqual(yes.replies, [introText('Book'), FIRST_QUESTION]);
    assert.equal(FIRST_QUESTION, '¿Qué te motiva a estudiar esto? ¿Qué quieres poder hacer al terminar este contenido?');
    assert.match(introText('Book'), /Puedes saltarte cualquier pregunta/);
    const intro = (await s.rows()).filter((n) => n.body === introText('Book') || n.body === FIRST_QUESTION);
    assert.deepEqual(intro.map((n) => [n.type, n.conversationId]), [['bot_message', cid(2)], ['bot_message', cid(2)]]);

    // Tapped again, or both buttons: answered, nothing new
    for (const answer of ['Yes', 'No'] as const) {
      const again = await s.tap(answer);
      assert.deepEqual([again.toast, again.edits, again.replies], ['Already answered.', [], []]);
    }
    assert.match((await s.send('/onboarding'))[0]!, /^The onboarding of Book is under way: just reply to the last question\. \/stop pauses it\.$/);

    await s.send('Quiero diseñar sistemas que escalen');
    await s.settle();
    assert.deepEqual(r.got.map((p) => [p.event, p.conversation_id, p.reason ?? null]), [
      ['message', cid(1), null],
      ['conversation_ended', cid(1), 'new_conversation'],
      ['onboarding', cid(2), null],
      ['message', cid(2), null],
    ]);
    assert.deepEqual(r.got[2]!.onboarding, {
      phase: 'start',
      stage: 'active',
      question_count: 8,
      last_question: 1,
      key_concepts: CONCEPTS,
      conversation_ids: [cid(2)],
      first_question: FIRST_QUESTION,
    });
    assert.equal(r.got[2]!.notebook?.slug, 'book');
    assert.deepEqual(r.got[3]!.onboarding, { phase: 'answer', stage: 'active', question_count: 8, last_question: 1, key_concepts: CONCEPTS, conversation_ids: [cid(2)] });
    // The raw answer is a note of mine, saved by the service
    const answer = (await s.rows()).find((n) => n.body === 'Quiero diseñar sistemas que escalen')!;
    assert.deepEqual([answer.type, answer.conversationId, answer.notebookId], ['note', cid(2), (await s.nbs.bySlug('book'))!.id]);
  } finally {
    r.close();
  }
});

test('skips, progress, /stop pauses with the point reached, silence after it, /onboarding resumes in a new conversation, done ends it', async () => {
  const r = await testReceiver();
  try {
    const s = await setup({ receiver: r });
    await s.send('/notebook new Book');
    s.writeMaterial('book');
    await s.onboarding.materialReady('book', CONCEPTS);
    await s.tap('Yes');
    await s.send('paso'); // a skip is just an answer the agent reads
    await s.onboarding.progress(undefined, { question: 2 });
    await s.send('para el trabajo');
    await s.onboarding.progress('book', { question: 4 });

    const stopped = await s.send('/stop');
    assert.deepEqual(stopped, [STOPPED_TEXT, '⏸️ Onboarding de Book en pausa (ibas por la pregunta 4 de 8). Lo retomas con /onboarding.']);
    assert.equal((await s.state()).stage, 'paused');
    assert.equal(s.conversations.current(), null);
    const pausedNote = (await s.rows()).at(-1)!;
    assert.equal(pausedNote.conversationId, null); // so a restart still sees the conversation as stopped

    // After /stop: plain notes and edits stay notes; nothing reaches the agent
    await s.send('se me ocurrió otra cosa');
    await s.send('- un concepto suelto');
    await s.settle();
    const before = r.got.length;
    assert.deepEqual(r.got.map((p) => [p.event, p.message?.text ?? p.reason ?? null]), [
      ['onboarding', null],
      ['message', 'paso'],
      ['message', 'para el trabajo'],
      ['conversation_ended', 'stop'],
    ]);

    const resumed = await s.send('/onboarding');
    assert.deepEqual(resumed, ['▶️ Retomamos el onboarding de Book donde lo dejaste (ibas por la pregunta 4 de 8). Puedes saltarte cualquier pregunta; /stop lo pausa.']);
    await s.send('sé algo de SQL');
    await s.settle();
    assert.deepEqual(r.got.slice(before).map((p) => [p.event, p.conversation_id, p.onboarding?.phase]), [
      ['onboarding', cid(2), 'resume'],
      ['message', cid(2), 'answer'],
    ]);
    assert.deepEqual(r.got[before]!.onboarding, { phase: 'resume', stage: 'active', question_count: 8, last_question: 4, key_concepts: CONCEPTS, conversation_ids: [cid(1), cid(2)] });
    assert.equal((await s.rows()).find((n) => n.body === 'se me ocurrió otra cosa')!.conversationId, null);

    // The idle timeout pauses it too, with the same message
    s.clock.advance(60 * 60_000);
    await s.settle();
    assert.equal(s.texts().at(-1), '⏸️ Onboarding de Book en pausa (ibas por la pregunta 4 de 8). Lo retomas con /onboarding.');
    assert.equal((await s.state()).stage, 'paused');
    assert.equal(r.got.at(-1)!.reason, 'idle');

    await s.send('/onboarding');
    const done = await s.onboarding.progress('book', { done: true });
    assert.deepEqual([done.onboarding!.stage, done.onboarding!.doneAt], ['done', '2026-11-07T13:00:00.000Z']);
    assert.equal((await s.send('/onboarding'))[0], 'The onboarding of Book is already done.');
    await assert.rejects(s.onboarding.progress('book', { question: 5 }), /already done/);
    // The conversation stays open after done; ending it no longer says onboarding is paused
    assert.deepEqual(await s.send('/stop'), [STOPPED_TEXT]);
    assert.equal((await s.state()).stage, 'done');
  } finally {
    r.close();
  }
});

test('/onboarding and Yes need the notebook to be current; progress before the start is refused; legacy notebooks wait for material', async () => {
  const r = await testReceiver();
  try {
    const s = await setup({ receiver: r });
    await s.send('/notebook new Book');
    s.writeMaterial('book');
    await s.onboarding.materialReady('book', CONCEPTS);
    await assert.rejects(s.onboarding.progress('book', { question: 2 }), /hasn't started/);
    await s.send('/notebook new Other');
    // Yes under Book's request while Other is current
    const yes = await s.tap('Yes', 'Book');
    assert.deepEqual([yes.edits, yes.replies], [[], ["Book isn't the current notebook. Switch with /notebook book, then send /onboarding."]]);
    assert.equal((await s.state()).stage, 'waiting_material');

    // A notebook from before onboarding existed (onboarding null) waits for material like a new one
    await s.db.update(notebooks).set({ onboarding: null }).where(eq(notebooks.slug, 'other'));
    assert.match((await s.send('/onboarding'))[0]!, /^⏳ The material for Other isn't ready yet/);
    await s.send('/notebook book');
    await s.send('/onboarding');
    assert.equal((await s.state()).stage, 'active');
  } finally {
    r.close();
  }
});

test('a restart resumes an onboarding conversation under 60 minutes old; a stale one is paused and /onboarding resumes it', async () => {
  const r = await testReceiver();
  try {
    const studyDir = tmpStudyDir();
    const s = await setup({ receiver: r, studyDir });
    await s.send('/notebook new Book');
    s.writeMaterial('book');
    await s.onboarding.materialReady('book', CONCEPTS);
    await s.tap('Yes');
    await s.send('para un proyecto');
    await s.settle();
    s.conversations.pause();
    const saved = await s.db.select().from(notes).orderBy(asc(notes.id));
    const nbRow = (await s.nbs.bySlug('book'))!;
    /** Puts the tables back as the old process left them, with the id sequences past the copied rows */
    const restore = async (p: Awaited<ReturnType<typeof setup>>) => {
      await p.db.insert(notebooks).overridingSystemValue().values(nbRow);
      await p.db.insert(notes).overridingSystemValue().values(saved);
      await p.db.execute(sql`SELECT setval(pg_get_serial_sequence('cornellius.notes', 'id'), 1000), setval(pg_get_serial_sequence('cornellius.notebooks', 'id'), 1000)`);
    };

    // A new process 10 minutes later
    const later = await setup({ receiver: r, studyDir, start: new Date('2026-11-07T12:10:00Z') });
    await restore(later);
    const resumed = await later.conversations.resume();
    assert.equal(resumed, cid(1));
    await later.onboarding.reconcile(resumed);
    assert.equal((await later.state()).stage, 'active');
    const before = r.got.length;
    await later.send('me interesa la parte de consenso');
    await later.settle();
    assert.deepEqual([r.got[before]!.event, r.got[before]!.onboarding?.phase], ['message', 'answer']);

    // Two hours later instead: not resumed, so the onboarding is paused and plain notes aren't forwarded
    const stale = await setup({ receiver: r, studyDir, start: new Date('2026-11-07T14:00:00Z') });
    await restore(stale);
    const none = await stale.conversations.resume();
    assert.equal(none, null);
    await stale.onboarding.reconcile(none);
    assert.equal((await stale.state()).stage, 'paused');
    const count = r.got.length;
    await stale.send('hola de nuevo');
    await stale.settle();
    assert.equal(r.got.length, count);
    assert.match((await stale.send('/onboarding'))[0]!, /^▶️ Retomamos el onboarding de Book/);
  } finally {
    r.close();
  }
});

test('a state saved with the nine-question numbering resumes in the eight-question one, mapped once and kept for reference', async () => {
  const r = await testReceiver();
  try {
    const s = await setup({ receiver: r });
    await s.send('/notebook new Book');
    s.writeMaterial('book');
    await s.onboarding.materialReady('book', CONCEPTS);
    const material = (await s.state()).material;
    // As a421dff left it: paused right after the old Q3 (depth), no questionSet
    await s.db
      .update(notebooks)
      .set({ onboarding: { stage: 'paused', material, lastQuestion: 3, conversationIds: [cid(7)], startedAt: '2026-11-07T11:00:00.000Z', doneAt: null } })
      .where(eq(notebooks.slug, 'book'));
    assert.deepEqual(await s.send('/onboarding'), ['▶️ Retomamos el onboarding de Book donde lo dejaste (ibas por la pregunta 2 de 8). Puedes saltarte cualquier pregunta; /stop lo pausa.']);
    await s.settle();
    assert.deepEqual([r.got.at(-1)!.onboarding?.last_question, r.got.at(-1)!.onboarding?.conversation_ids], [2, [cid(7), cid(1)]]);
    const saved = await s.state();
    assert.deepEqual([saved.questionSet, saved.lastQuestion, saved.legacyLastQuestion, saved.stage], [2, 2, 3, 'active']);

    // Saved in the new numbering now, so it's never mapped again
    await s.onboarding.progress('book', { question: 3 });
    await s.send('/stop');
    assert.match((await s.send('/onboarding'))[0]!, /ibas por la pregunta 3 de 8/);
    assert.equal((await s.state()).legacyLastQuestion, 3);
  } finally {
    r.close();
  }
});

test('legacy numbering maps every old question onto the eight', () => {
  const legacy = (last: number | null) => currentNumbering({ stage: 'paused', material: null, lastQuestion: last, conversationIds: [], startedAt: null, doneAt: null });
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => legacy(n).lastQuestion), [1, 2, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual([legacy(null).lastQuestion, legacy(null).questionSet], [null, 2]);
  const current = { stage: 'active' as const, material: null, lastQuestion: 3, conversationIds: [], startedAt: null, doneAt: null, questionSet: 2 as const };
  assert.equal(currentNumbering(current), current);
});

test('answers in an onboarding conversation stay with its notebook when I create or switch to another meanwhile', async () => {
  const r = await testReceiver();
  try {
    const s = await setup({ receiver: r });
    await s.send('/notebook new Book');
    s.writeMaterial('book');
    await s.onboarding.materialReady('book', CONCEPTS);
    await s.tap('Yes');
    const book = (await s.nbs.bySlug('book'))!;

    await s.send('/notebook new Other');
    await s.send('para un examen');
    await s.send('/notebook book');
    await s.send('/notebook other');
    await s.send('- un concepto durante el onboarding');
    await s.settle();
    const other = (await s.nbs.bySlug('other'))!;
    const rows = await s.rows();
    const answer = (body: string) => rows.find((n) => n.body === body)!;
    assert.deepEqual([answer('para un examen').notebookId, answer('para un examen').conversationId], [book.id, cid(1)]);
    assert.equal(answer('un concepto durante el onboarding').notebookId, book.id);
    const forwarded = r.got.filter((p) => p.event === 'message');
    assert.deepEqual(forwarded.map((p) => [p.notebook?.slug, p.onboarding?.phase]), [['book', 'answer'], ['book', 'answer']]);
    assert.equal((await s.state('other')).stage, 'waiting_material');

    // After /stop, notes go to the current notebook again and nothing is forwarded
    await s.send('/stop');
    await s.send('nota suelta');
    await s.settle();
    assert.equal((await s.rows()).find((n) => n.body === 'nota suelta')!.notebookId, other.id);
    assert.equal(r.got.filter((p) => p.event === 'message').length, 2);
  } finally {
    r.close();
  }
});
