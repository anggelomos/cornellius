import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asc } from 'drizzle-orm';
import { createCommands } from '../src/commands.ts';
import { loadConfig } from '../src/config.ts';
import { createConversations } from '../src/conversations.ts';
import { createCore } from '../src/core.ts';
import { createNotebooks } from '../src/notebooks.ts';
import { notes } from '../src/schema.ts';
import { createStore } from '../src/store.ts';
import { createWaker, type WakePayload } from '../src/wake.ts';
import { createWakeTargets, parseNotebookBots } from '../src/wake-targets.ts';
import { fakeTelegram, manualClock, memLog, testDb, testReceiver, tmpStudyDir } from './helpers.ts';

const SECRET = 'sub-bot-secret-key-123';
const bots = (o: unknown) => JSON.stringify(o);

// ── NOTEBOOK_BOTS parsing ──

test('NOTEBOOK_BOTS: empty or unset means no sub-bots; a valid map is read by slug', () => {
  assert.equal(parseNotebookBots(undefined).size, 0);
  assert.equal(parseNotebookBots('  ').size, 0);
  const m = parseNotebookBots(bots({ 'software-factories': { url: 'https://grok.test/a', key: ` ${SECRET} ` }, ddia: { url: 'http://127.0.0.1:9/x', key: 'k2' } }));
  assert.deepEqual([...m.entries()], [
    ['software-factories', { url: 'https://grok.test/a', key: SECRET }],
    ['ddia', { url: 'http://127.0.0.1:9/x', key: 'k2' }],
  ]);
});

test('NOTEBOOK_BOTS: every bad shape fails clearly, and no message ever contains a key', () => {
  const cases: [string, RegExp][] = [
    [`{"a":{"url":"https://x","key":"${SECRET}"`, /not valid JSON/],
    [`not json ${SECRET}`, /not valid JSON/],
    [bots([{ url: 'https://x', key: SECRET }]), /JSON object keyed by notebook slug/],
    ['"just a string"', /JSON object/],
    [bots({ 'Bad Slug': { url: 'https://x', key: SECRET } }), /"Bad Slug" isn't a notebook slug/],
    [bots({ 'trailing-': { url: 'https://x', key: SECRET } }), /isn't a notebook slug/],
    [`{"dup":{"url":"https://a","key":"${SECRET}"},"dup":{"url":"https://b","key":"${SECRET}"}}`, /"dup" more than once/],
    [bots({ a: 'https://x' }), /NOTEBOOK_BOTS\.a must be an object/],
    [bots({ a: { url: 'ftp://x', key: SECRET } }), /NOTEBOOK_BOTS\.a\.url must be an http\(s\) URL/],
    [bots({ a: { url: 'not a url', key: SECRET } }), /a\.url must be an http\(s\) URL/],
    [bots({ a: { key: SECRET } }), /a\.url must be/],
    [bots({ a: { url: 'https://x', key: '  ' } }), /NOTEBOOK_BOTS\.a\.key must be a non-empty string/],
    [bots({ a: { url: 'https://x' } }), /a\.key must be/],
    [bots({ a: { url: 'https://x', key: SECRET, token: SECRET } }), /unknown fields \(token\)/],
  ];
  for (const [raw, re] of cases) {
    assert.throws(() => parseNotebookBots(raw), (err: Error) => {
      assert.match(err.message, re, raw);
      assert.ok(!err.message.includes(SECRET), `key leaked: ${err.message}`);
      return true;
    });
  }
});

test('config reads NOTEBOOK_BOTS and refuses to start on a bad one, without the key in the error', () => {
  const ENV = { DATABASE_URL: 'postgresql://x', INTERNAL_TOKEN: 'i', QUERY_DATABASE_URL: 'postgresql://ro', MCP_TOKEN: 't', TELEGRAM_BOT_TOKEN: '1:abc', TELEGRAM_USER_ID: '42', TELEGRAM_WEBHOOK_SECRET: 's' };
  assert.equal(loadConfig(ENV).notebookBots.size, 0);
  assert.deepEqual([...loadConfig({ ...ENV, NOTEBOOK_BOTS: bots({ c: { url: 'https://grok.test/c', key: SECRET } }) }).notebookBots.keys()], ['c']);
  assert.throws(() => loadConfig({ ...ENV, NOTEBOOK_BOTS: bots({ c: { url: 'nope', key: SECRET } }) }), (err: Error) => /c\.url/.test(err.message) && !err.message.includes(SECRET));
});

// ── The resolver ──

test('resolveWakeTarget: a mapped slug gets its bot; unmapped, null and undefined get the default', () => {
  const t = createWakeTargets({ url: 'https://grok.test/default', key: 'dk', bots: parseNotebookBots(bots({ course: { url: 'https://grok.test/course', key: SECRET } })) });
  assert.deepEqual(t.resolveWakeTarget('course'), { name: 'course', url: 'https://grok.test/course', key: SECRET });
  for (const slug of ['other', undefined, null, '']) assert.deepEqual(t.resolveWakeTarget(slug), { name: 'default', url: 'https://grok.test/default', key: 'dk' }, String(slug));
  assert.deepEqual(t.slugs(), ['course']);
  // No mapping: everything goes to the default, as before decision 75
  assert.equal(createWakeTargets({ url: 'u', key: 'k' }).resolveWakeTarget('course').name, 'default');
});

// ── The waker ──

const payload = (n: number, slug: string | null): WakePayload => ({
  event: 'message', conversation_id: 'c1', message: { note_id: n, type: 'note', text: `m${n}` }, replied_to: null,
  notebook: slug ? { slug, name: slug, folder: `/s/${slug}/` } : null, active_chapter: null, sent_at: 'now',
});

function recordingFetch(fail: Set<string> = new Set()) {
  const seen: { url: string; auth: string; note: number }[] = [];
  const doFetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, auth: (init.headers as Record<string, string>).Authorization!, note: JSON.parse(init.body as string).message.note_id });
    return new Response('', { status: fail.has(url) ? 500 : 200 });
  }) as unknown as typeof fetch;
  return { seen, doFetch };
}

test('the waker posts each payload to its notebook\'s bot (or the route given), and never logs a key', async () => {
  const { seen, doFetch } = recordingFetch();
  const { log, lines } = memLog();
  const targets = createWakeTargets({ url: 'https://grok.test/default', key: 'default-key', bots: parseNotebookBots(bots({ course: { url: 'https://grok.test/course', key: SECRET } })) });
  const waker = createWaker({ targets, log, fetch: doFetch, sleep: async () => {} });
  waker.send(payload(1, 'course'));
  waker.send(payload(2, 'unmapped'));
  waker.send(payload(3, null));
  waker.send(payload(4, 'unmapped'), 'course'); // a conversation pinned to the course bot
  waker.send(payload(5, 'course'), null); // pinned to the default
  await waker.idle();
  const by = (n: number) => seen.find((s) => s.note === n)!;
  assert.deepEqual([1, 2, 3, 4, 5].map((n) => [by(n).url, by(n).auth]), [
    ['https://grok.test/course', `Bearer ${SECRET}`],
    ['https://grok.test/default', 'Bearer default-key'],
    ['https://grok.test/default', 'Bearer default-key'],
    ['https://grok.test/course', `Bearer ${SECRET}`],
    ['https://grok.test/default', 'Bearer default-key'],
  ]);
  assert.deepEqual(lines.filter((l) => l.msg === 'wake delivered').map((l) => { const o = l.obj as { noteId: number; target: string }; return `${o.noteId}:${o.target}`; }).sort(), ['1:course', '2:default', '3:default', '4:course', '5:default']);
  assert.ok(!JSON.stringify(lines).includes(SECRET) && !JSON.stringify(lines).includes('default-key'));
});

test('one queue per target: a bot that keeps failing never holds up another bot\'s wake-ups', async () => {
  const { seen, doFetch } = recordingFetch(new Set(['https://grok.test/course']));
  let release!: () => void;
  const blocked = new Promise<void>((r) => (release = r));
  const { log, lines } = memLog();
  const gaveUp: number[] = [];
  const targets = createWakeTargets({ url: 'https://grok.test/default', key: 'dk', bots: parseNotebookBots(bots({ course: { url: 'https://grok.test/course', key: SECRET } })) });
  // The course bot's retries wait until released; the default bot's payload must get through meanwhile
  const waker = createWaker({ targets, log, fetch: doFetch, sleep: () => blocked, onGiveUp: async (p) => void gaveUp.push(p.message!.note_id) });
  void waker.send(payload(1, 'course'));
  const second = waker.send(payload(2, 'course'));
  await waker.send(payload(3, null));
  assert.deepEqual(seen.map((s) => s.note), [1, 3]);
  release();
  await second;
  await waker.idle();
  assert.deepEqual(gaveUp, [1, 2]); // the course bot's own order is kept
  assert.ok(lines.some((l) => l.msg === 'wake gave up' && (l.obj as { target: string }).target === 'course'));
  assert.ok(!JSON.stringify(lines).includes(SECRET));
});

// ── Every wake path, end to end ──

const cid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

async function setup(start = new Date('2026-12-02T12:00:00Z')) {
  const defaultBot = await testReceiver();
  const courseBot = await testReceiver();
  const { db } = await testDb();
  const store = createStore(db);
  const { log, lines } = memLog();
  const clock = manualClock(start);
  const nbs = createNotebooks({ db, studyDir: tmpStudyDir(), log });
  const say = (text: string) => core.say(text);
  const targets = createWakeTargets({ url: defaultBot.url, key: 'default-key', bots: parseNotebookBots(bots({ course: { url: courseBot.url, key: SECRET } })) });
  const waker = createWaker({ targets, log, sleep: async () => {} });
  let n = 0;
  const conversations = createConversations({ store, notebooks: nbs, waker, say, log, now: clock.now, schedule: clock.schedule, newId: () => cid(++n) });
  const commands = createCommands({ notebooks: nbs, store, say, log, stop: () => conversations.stop() });
  const core = createCore({
    store,
    telegram: fakeTelegram().api,
    chatId: 42,
    log,
    conversationIdFor: (p) => conversations.idFor(p),
    currentConversationId: () => conversations.current(),
    afterSave: (note) => conversations.noteSaved(note),
    onCommand: commands.handle,
  });
  let ids = 0;
  const send = async (text: string) => {
    const id = 100 + ++ids;
    await core.handleUpdate({ kind: 'message', updateId: id, messageId: id, date: clock.now(), text, replyToMessageId: null });
  };
  const settle = async () => {
    await conversations.idle();
    await waker.idle();
  };
  /** [event, notebook slug] of what each bot got */
  const got = (r: typeof defaultBot) => r.got.map((p) => [p.event, p.notebook?.slug ?? null, p.message?.text ?? null]);
  const close = () => (defaultBot.close(), courseBot.close());
  return { db, nbs, conversations, waker, clock, send, settle, got, defaultBot, courseBot, close, lines };
}

test('notes and questions with @ go to their notebook\'s bot; unmapped notebooks and no notebook go to the default', async () => {
  const s = await setup();
  try {
    await s.send('@ no notebook yet');
    await s.send('/stop');
    await s.nbs.create('Course');
    await s.send('?@ why does it work?');
    await s.send('- a concept in the same conversation');
    await s.send('/stop');
    await s.nbs.create('Other book');
    await s.send('@ about the other book');
    await s.settle();
    assert.deepEqual(s.got(s.courseBot), [
      ['message', 'course', 'why does it work?'],
      ['message', 'course', 'a concept in the same conversation'],
      ['conversation_ended', 'course', null],
    ]);
    assert.deepEqual(s.got(s.defaultBot), [
      ['message', null, 'no notebook yet'],
      ['conversation_ended', null, null],
      ['message', 'other-book', 'about the other book'],
    ]);
    assert.deepEqual(s.courseBot.auth.map((a) => a === `Bearer ${SECRET}`), [true, true, true]);
    assert.ok(!JSON.stringify(s.lines).includes(SECRET));
  } finally {
    s.close();
  }
});

test('a conversation stays with the bot it started with, even after switching notebooks, until it ends', async () => {
  const s = await setup();
  try {
    await s.nbs.create('Other book');
    await s.nbs.create('Course');
    await s.send('@ started on the course');
    await s.nbs.switchTo('other-book');
    await s.send('still the same conversation');
    s.clock.advance(60 * 60_000); // idle
    await s.settle();
    await s.send('@ a new one on the other book');
    await s.settle();
    assert.deepEqual(s.got(s.courseBot), [
      ['message', 'course', 'started on the course'],
      ['message', 'other-book', 'still the same conversation'],
      ['conversation_ended', 'other-book', null],
    ]);
    assert.deepEqual(s.got(s.defaultBot), [['message', 'other-book', 'a new one on the other book']]);
  } finally {
    s.close();
  }
});

test('/help, onboarding and quiz events go to the bot of their notebook', async () => {
  const s = await setup();
  try {
    const other = await s.nbs.create('Other book');
    const course = await s.nbs.create('Course');
    // /help with the course current: the help conversation is the course bot's
    await s.conversations.openHelp();
    await s.conversations.helpEvent();
    await s.send('how do I make a notebook?');
    // An onboarding of the other book, opened while the course is current
    await s.conversations.openOnboarding(other.id);
    await s.conversations.onboardingEvent(other, 'start', 'Q1');
    await s.send('my answer');
    await s.send('/stop');
    // Quiz events: the quiz's notebook decides, not the current one
    await s.conversations.event('create_pre_chapter_quiz', { chapter: 1, kind: 'pre' }, other);
    await s.conversations.event('quiz_submitted', { id: 7, chapter: 1, kind: 'pre' }, course);
    await s.settle();
    assert.deepEqual(s.got(s.courseBot), [
      ['help', 'course', null],
      ['message', 'course', 'how do I make a notebook?'],
      ['conversation_ended', 'course', null],
      ['quiz_submitted', 'course', null],
    ]);
    assert.deepEqual(s.got(s.defaultBot), [
      ['onboarding', 'other-book', null],
      ['message', 'other-book', 'my answer'],
      ['conversation_ended', 'course', null],
      ['create_pre_chapter_quiz', 'other-book', null],
    ]);
  } finally {
    s.close();
  }
});

test('after a restart, a resumed conversation goes back to the bot of its first note\'s notebook', async () => {
  const s = await setup(new Date('2026-12-02T12:30:00Z'));
  try {
    const course = await s.nbs.create('Course');
    await s.nbs.create('Other book'); // now current
    await s.db.insert(notes).values({ type: 'note', body: 'hi', notebookId: course.id, conversationId: cid(9), createdAt: new Date('2026-12-02T12:20:00Z') });
    assert.equal(await s.conversations.resume(), cid(9));
    await s.send('back after the restart');
    await s.send('/stop');
    await s.settle();
    assert.deepEqual(s.got(s.courseBot), [
      ['message', 'other-book', 'back after the restart'],
      ['conversation_ended', 'other-book', null],
    ]);
    assert.deepEqual(s.got(s.defaultBot), []);
    assert.equal((await s.db.select().from(notes).orderBy(asc(notes.id))).at(-2)!.conversationId, cid(9));
  } finally {
    s.close();
  }
});
