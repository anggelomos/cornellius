import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { asc, eq } from 'drizzle-orm';
import { createApp } from '../src/app.ts';
import { readEnv, run as runCli } from '../src/cli.ts';
import { HubError, type Artifact } from '../src/hub.ts';
import { internalRouter } from '../src/internal.ts';
import { createNotebooks } from '../src/notebooks.ts';
import { PLACEHOLDER, renderQuizPage, type QuizPageData } from '../src/quiz-page.ts';
import { createQuizWaiter, responseValues } from '../src/quiz-waiter.ts';
import { createQuizService, quizScore } from '../src/quizzes.ts';
import { notebooks, quizItems, quizzes } from '../src/schema.ts';
import { memLog, testDb, tmpStudyDir } from './helpers.ts';

const TEMPLATE = `<!doctype html><title>quiz</title><script type="application/json" id="quiz-data">${PLACEHOLDER}</script>`;

/** artifact-hub in memory: create, update, and a wait that answers from a script */
function fakeHub() {
  const artifacts = new Map<string, Artifact & { html: string }>();
  const waits: (Partial<Artifact> | Error)[] = [];
  const calls: string[] = [];
  let n = 0;
  return {
    artifacts,
    waits,
    calls,
    failCreate: false,
    async create(a: { title: string; project: string; type: string; html: string; data?: unknown }) {
      calls.push(`create ${a.title}`);
      if (this.failCreate) throw new HubError(500, 'disk full');
      const id = `art${++n}`;
      const art = { id, url: `https://hub.test/a/${id}/`, status: 'awaiting' as const, expired: false, data: a.data, response: null, html: a.html };
      artifacts.set(id, art);
      return art;
    },
    async update(id: string, patch: { html?: string; data?: unknown; status?: Artifact['status'] }) {
      calls.push(`update ${id} ${Object.keys(patch).sort().join(',')}${patch.status ? `=${patch.status}` : ''}`);
      const art = artifacts.get(id)!;
      Object.assign(art, patch.html ? { html: patch.html } : {}, 'data' in patch ? { data: patch.data } : {}, patch.status ? { status: patch.status } : {});
      return art;
    },
    async wait(id: string) {
      calls.push(`wait ${id}`);
      const next = waits.shift();
      if (next instanceof Error) throw next;
      const art = artifacts.get(id)!;
      if (next) Object.assign(art, next);
      return art;
    },
  };
}

const chapters = [
  { n: 1, name: 'Intro', file: 'a', status: 'active' as const, preOfferedAt: null, doneAt: null },
  { n: 2, name: 'Storage', file: 'b', status: 'todo' as const, preOfferedAt: null, doneAt: null },
];
const questions = (k: number) => Array.from({ length: k }, (_, i) => ({ question: `Question ${i + 1}?`, concept: `concept ${i + 1}` }));

async function setup(opts: { template?: string | null } = {}) {
  const { db } = await testDb();
  const { log, lines } = memLog();
  const templateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cornellius-template-'));
  if (opts.template !== null) fs.writeFileSync(path.join(templateDir, 'quiz.html'), opts.template ?? TEMPLATE);
  const nbs = createNotebooks({ db, studyDir: tmpStudyDir(), log });
  const nb = await nbs.create('Designing Data-Intensive Applications');
  await db.update(notebooks).set({ chapters, activeChapter: 1 }).where(eq(notebooks.id, nb.id));
  const hub = fakeHub();
  const links: string[] = [];
  const watched: { id: number; artifactId: string }[] = [];
  const service = createQuizService({ db, notebooks: nbs, hub, sendLink: async (t) => void links.push(t), watch: (q) => void watched.push(q), templateDir, log });
  const submitted: number[] = [];
  const waits: number[] = [];
  const waiter = createQuizWaiter({ db, hub, log, onSubmitted: async (id) => void submitted.push(id), sleep: async (ms) => void waits.push(ms) });
  const items = (quizId: number) => db.select().from(quizItems).where(eq(quizItems.quizId, quizId)).orderBy(asc(quizItems.position));
  return { db, nb, hub, service, waiter, links, watched, submitted, waits, items, lines, templateDir };
}

/** The page data embedded in an artifact's HTML */
const embedded = (html: string): QuizPageData => JSON.parse(/<script type="application\/json" id="quiz-data">(.*)<\/script>/s.exec(html)![1]!);

test('quizScore: correct 1, partial 0.5, wrong 0, averaged', () => {
  assert.equal(quizScore(['correct', 'correct', 'partial', 'wrong']), 0.625);
  assert.equal(quizScore(['correct', 'partial']), 0.75);
  assert.equal(quizScore(['wrong']), 0);
  assert.equal(quizScore(['correct', 'correct', 'wrong']), 0.667);
});

test('renderQuizPage escapes the JSON so it cannot close its script tag', () => {
  const data = { quiz_id: 1, title: '</script><script>alert(1)</script>', questions: [] } as unknown as QuizPageData;
  const html = renderQuizPage(TEMPLATE, data);
  assert.equal(html.match(/<\/script>/g)!.length, 1);
  assert.deepEqual(embedded(html).title, '</script><script>alert(1)</script>');
  assert.equal(renderQuizPage(`a ${PLACEHOLDER} b`, { x: '$&' } as unknown as QuizPageData), 'a {"x":"$&"} b');
});

test('create: rows in one go, the page published with q<item id> fields, the link sent, the waiter started', async () => {
  const s = await setup();
  const r = await s.service.create({ notebook: s.nb.slug, chapter: 2, kind: 'pre', questions: questions(5) });
  const [quiz] = await s.db.select().from(quizzes);
  const items = await s.items(quiz!.id);
  assert.deepEqual([quiz!.kind, quiz!.chapter, quiz!.artifactId, quiz!.artifactUrl, quiz!.score], ['pre', 2, 'art1', 'https://hub.test/a/art1/', null]);
  assert.deepEqual(items.map((i) => [i.position, i.question, i.conceptTested, i.answer]), questions(5).map((q, i) => [i + 1, q.question, q.concept, null]));
  assert.deepEqual(r, { quiz_id: quiz!.id, artifact_id: 'art1', url: 'https://hub.test/a/art1/', items: items.map((i) => ({ id: i.id, position: i.position })) });

  const art = s.hub.artifacts.get('art1')!;
  const page = embedded(art.html);
  assert.deepEqual(page, art.data);
  assert.equal(page.title, 'Pre-quiz: 2. Storage');
  assert.deepEqual(page.notebook, { slug: s.nb.slug, title: s.nb.title });
  assert.deepEqual(page.questions.map((q) => q.field), items.map((i) => `q${i.id}`));
  assert.equal(page.results, null);
  assert.deepEqual(s.hub.calls, ['create Pre-quiz: 2. Storage · Designing Data-Intensive Applications']);
  assert.deepEqual(s.links, ['📝 Your pre-quiz for chapter 2. Storage is ready: https://hub.test/a/art1/']);
  assert.deepEqual(s.watched, [{ id: quiz!.id, artifactId: 'art1' }]);
});

test('create refuses bad files, unknown notebooks or chapters, and a missing template, before writing anything', async () => {
  const s = await setup();
  const refuse = (input: unknown, re: RegExp) => assert.rejects(s.service.create(input), re);
  await refuse({ notebook: s.nb.slug, chapter: 1, kind: 'pre', questions: questions(4) }, /5 to 10 questions/);
  await refuse({ notebook: s.nb.slug, chapter: 1, kind: 'pre', questions: questions(11) }, /5 to 10 questions/);
  await refuse({ notebook: s.nb.slug, chapter: 1, kind: 'mid', questions: questions(5) }, /Invalid quiz file: kind/);
  await refuse({ notebook: s.nb.slug, chapter: 1, kind: 'pre', questions: [{ question: '', concept: 'x' }, ...questions(4)] }, /questions\.0\.question/);
  await refuse({ notebook: 'nope', chapter: 1, kind: 'pre', questions: questions(5) }, /No notebook called "nope"/);
  await refuse({ notebook: s.nb.slug, chapter: 9, kind: 'pre', questions: questions(5) }, /has no chapter 9/);
  fs.rmSync(path.join(s.templateDir, 'quiz.html'));
  await refuse({ notebook: s.nb.slug, chapter: 1, kind: 'pre', questions: questions(5) }, /quiz page template is missing/);
  fs.writeFileSync(path.join(s.templateDir, 'quiz.html'), '<html>no placeholder</html>');
  await refuse({ notebook: s.nb.slug, chapter: 1, kind: 'pre', questions: questions(5) }, /must contain \{\{quiz_json\}\} exactly once/);
  assert.equal((await s.db.select().from(quizzes)).length, 0);
});

test('a failed publish rolls the quiz back', async () => {
  const s = await setup();
  s.hub.failCreate = true;
  await assert.rejects(s.service.create({ notebook: s.nb.slug, chapter: 1, kind: 'post', questions: questions(5) }), /Publishing the quiz page failed: artifact-hub 500: disk full/);
  assert.equal((await s.db.select().from(quizzes)).length, 0);
  assert.equal((await s.db.select().from(quizItems)).length, 0);
  assert.deepEqual([s.links, s.watched], [[], []]);
});

test('the waiter saves my answers once, marks the page done and wakes the agent once, also across a restart', async () => {
  const s = await setup();
  const { quiz_id: quizId, items } = await s.service.create({ notebook: s.nb.slug, chapter: 1, kind: 'pre', questions: questions(5) });
  const values = Object.fromEntries(items.slice(0, 4).map((i, k) => [`q${i.id}`, `answer ${k + 1}`]));
  s.hub.waits.push({}, { status: 'responded', response: { value: { form: null, values }, via: 'form', submittedAt: '2026-11-02T23:10:00Z' } });
  s.waiter.watch({ id: quizId, artifactId: 'art1' });
  s.waiter.watch({ id: quizId, artifactId: 'art1' }); // a second watch of the same quiz is ignored
  await s.waiter.idle();

  const saved = await s.items(quizId);
  assert.deepEqual(saved.map((i) => i.answer), ['answer 1', 'answer 2', 'answer 3', 'answer 4', '']);
  assert.ok(saved.every((i) => i.submittedAt?.toISOString() === '2026-11-02T23:10:00.000Z'));
  assert.equal(s.hub.artifacts.get('art1')!.status, 'done');
  assert.deepEqual(s.submitted, [quizId]);
  assert.deepEqual(s.hub.calls.slice(1), ['wait art1', 'wait art1', 'update art1 status=done']);

  // A new process: the hub still has the response; nothing is saved or woken again
  const again = createQuizWaiter({ db: s.db, hub: s.hub, log: memLog().log, onSubmitted: async (id) => void s.submitted.push(id), sleep: async () => {} });
  again.watch({ id: quizId, artifactId: 'art1' });
  await again.idle();
  assert.deepEqual(s.submitted, [quizId]);
  assert.deepEqual((await s.items(quizId)).map((i) => i.answer), ['answer 1', 'answer 2', 'answer 3', 'answer 4', '']);
});

test('a restart between saving and the done PATCH finishes the PATCH without waking twice', async () => {
  const s = await setup();
  const { quiz_id: quizId, items } = await s.service.create({ notebook: s.nb.slug, chapter: 1, kind: 'pre', questions: questions(5) });
  await s.db.update(quizItems).set({ answer: 'x', submittedAt: new Date() }).where(eq(quizItems.quizId, quizId));
  s.hub.waits.push({ status: 'responded', response: { value: { values: { [`q${items[0]!.id}`]: 'different' } }, via: 'form', submittedAt: '2026-11-02T23:10:00Z' } });
  s.waiter.watch({ id: quizId, artifactId: 'art1' });
  await s.waiter.idle();
  assert.equal(s.hub.artifacts.get('art1')!.status, 'done');
  assert.deepEqual(s.submitted, []);
  assert.equal((await s.items(quizId))[0]!.answer, 'x');
});

test('the waiter retries hub errors with growing delays, and stops on expiry, a done page without answers, or a gone artifact', async () => {
  const s = await setup();
  const { quiz_id: quizId } = await s.service.create({ notebook: s.nb.slug, chapter: 1, kind: 'pre', questions: questions(5) });
  s.hub.waits.push(new HubError(undefined, 'ECONNREFUSED'), new HubError(502, 'bad gateway'), { expired: true });
  s.waiter.watch({ id: quizId, artifactId: 'art1' });
  await s.waiter.idle();
  assert.deepEqual(s.waits, [5000, 10000]);
  assert.ok(s.lines.some((l) => l.msg === 'quiz artifact expired before an answer; stopped waiting'));

  s.hub.artifacts.get('art1')!.expired = false;
  s.hub.waits.push({ status: 'done' });
  s.waiter.watch({ id: quizId, artifactId: 'art1' });
  await s.waiter.idle();
  assert.ok(s.lines.some((l) => l.msg === 'quiz artifact is done without an answer; stopped waiting'));

  s.hub.waits.push(new HubError(404, 'no artifact with id art1'));
  s.waiter.watch({ id: quizId, artifactId: 'art1' });
  await s.waiter.idle();
  assert.ok(s.lines.some((l) => l.msg === 'quiz artifact is gone; stopped waiting'));
  assert.deepEqual(s.submitted, []);
});

test('responseValues reads {form, values} and plain objects', () => {
  assert.deepEqual(responseValues({ form: 'quiz', values: { q1: 'a' } }), { q1: 'a' });
  assert.deepEqual(responseValues({ q1: 'a' }), { q1: 'a' });
  assert.deepEqual(responseValues('text'), {});
});

test('grade: needs answers and every item; computes the score; saves; shows the results on the page', async () => {
  const s = await setup();
  const { quiz_id: quizId, items } = await s.service.create({ notebook: s.nb.slug, chapter: 1, kind: 'post', questions: questions(5) });
  const verdicts = ['correct', 'correct', 'partial', 'wrong', 'correct'] as const;
  const grade = { quiz_id: quizId, summary: 'Solid on logs; compaction is the gap.', score: 0.1, items: items.map((i, k) => ({ id: i.id, verdict: verdicts[k], feedback: `feedback ${k + 1}` })) };

  await assert.rejects(s.service.grade(quizId, grade), /hasn't been answered yet/);
  await s.db.update(quizItems).set({ answer: 'my answer', submittedAt: new Date() }).where(eq(quizItems.quizId, quizId));
  s.hub.artifacts.get('art1')!.status = 'done';

  await assert.rejects(s.service.grade(quizId + 1, grade), /for quiz \d+, not \d+/);
  await assert.rejects(s.service.grade(quizId, { ...grade, items: grade.items.slice(1) }), /missing \d+/);
  await assert.rejects(s.service.grade(quizId, { ...grade, items: [...grade.items, { id: 999, verdict: 'wrong', feedback: 'x' }] }), /not in this quiz 999/);
  await assert.rejects(s.service.grade(quizId, { ...grade, items: grade.items.map((i) => ({ ...i, verdict: 'great' })) }), /Invalid grade file/);

  const r = await s.service.grade(quizId, grade);
  assert.deepEqual(r, { quiz_id: quizId, score: 0.7, correct: 3, partial: 1, wrong: 1, page_updated: true, url: 'https://hub.test/a/art1/' });
  const [quiz] = await s.db.select().from(quizzes);
  assert.deepEqual([quiz!.score, quiz!.summary], [0.7, 'Solid on logs; compaction is the gap.']);
  assert.ok(quiz!.gradedAt);
  assert.deepEqual((await s.items(quizId)).map((i) => [i.verdict, i.feedback]), verdicts.map((v, k) => [v, `feedback ${k + 1}`]));

  const art = s.hub.artifacts.get('art1')!;
  assert.equal(art.status, 'done');
  const page = embedded(art.html);
  assert.equal(page.results!.score, 0.7);
  assert.deepEqual(page.results!.items.map((i) => [i.verdict, i.answer]), verdicts.map((v) => [v, 'my answer']));
  assert.deepEqual(art.data, page);
  assert.deepEqual(await s.service.openQuizzes(), []); // graded quizzes aren't watched after a restart
});

test('/internal: loopback CLI only: tunnel requests get 404, a bad token 401, refusals 400', async () => {
  const s = await setup();
  const server = createApp({ internal: internalRouter('internal-token', { quizzes: s.service, log: memLog().log }) }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/internal/quizzes`;
  const post = (url: string, body: unknown, headers: Record<string, string> = { Authorization: 'Bearer internal-token' }) =>
    fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  try {
    assert.equal((await post(base, {}, { Authorization: 'Bearer internal-token', 'Cf-Connecting-Ip': '1.2.3.4' })).status, 404);
    assert.equal((await post(base, {}, {})).status, 401);
    assert.equal((await post(base, {}, { Authorization: 'Bearer wrong' })).status, 401);
    const refused = await post(base, { notebook: 'nope', chapter: 1, kind: 'pre', questions: questions(5) });
    assert.deepEqual([refused.status, await refused.json()], [400, { error: 'No notebook called "nope".' }]);
    const ok = await post(base, { notebook: s.nb.slug, chapter: 1, kind: 'pre', questions: questions(5) });
    assert.equal(ok.status, 200);
    const { quiz_id } = (await ok.json()) as { quiz_id: number };
    assert.equal((await post(`${base}/${quiz_id}/grade`, { quiz_id, summary: 's', items: [] })).status, 400);
    assert.equal((await post(`${base}/abc/grade`, {})).status, 400);
  } finally {
    server.close();
  }
});

test('the CLI posts the file with the token, prints the result, deletes the file on success, and keeps it on errors', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cornellius-cli-'));
  const file = (name: string, body: unknown) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, typeof body === 'string' ? body : JSON.stringify(body));
    return p;
  };
  const seen: { url: string; auth: string; body: unknown }[] = [];
  const answer = (status: number, body: unknown) =>
    (async (url: string, init: RequestInit) => {
      seen.push({ url, auth: (init.headers as Record<string, string>).Authorization!, body: JSON.parse(init.body as string) });
      return new Response(JSON.stringify(body), { status });
    }) as unknown as typeof fetch;
  const envText = 'PORT=8788\nINTERNAL_TOKEN=tok\nOTHER="x"\n';
  assert.deepEqual(readEnv(envText), { PORT: '8788', INTERNAL_TOKEN: 'tok', OTHER: 'x' });

  const created = file('create.json', { notebook: 'n', chapter: 1, kind: 'pre', questions: [] });
  assert.deepEqual(await runCli(['quiz', 'create', created], { envText, fetch: answer(200, { quiz_id: 7, url: 'u' }) }), { quiz_id: 7, url: 'u' });
  assert.deepEqual([seen[0]!.url, seen[0]!.auth], ['http://127.0.0.1:8788/internal/quizzes', 'Bearer tok']);
  assert.equal(fs.existsSync(created), false);

  const graded = file('grade.json', { quiz_id: 7, summary: 's', items: [] });
  await runCli(['quiz', 'grade', graded], { envText, fetch: answer(200, { score: 1 }) });
  assert.equal(seen[1]!.url, 'http://127.0.0.1:8788/internal/quizzes/7/grade');

  const code = (p: Promise<unknown>) => p.then(() => 0, (e: { code: number }) => e.code);
  const kept = file('kept.json', { quiz_id: 7 });
  assert.equal(await code(runCli(['quiz', 'grade', kept], { envText, fetch: answer(400, { error: 'missing 3' }) })), 2);
  assert.equal(await code(runCli(['quiz', 'grade', kept], { envText, fetch: answer(500, { error: 'boom' }) })), 3);
  const down = (async () => {
    throw new TypeError('fetch failed');
  }) as unknown as typeof fetch;
  assert.equal(await code(runCli(['quiz', 'grade', kept], { envText, fetch: down })), 3);
  assert.ok(fs.existsSync(kept));
  assert.equal(await code(runCli(['quiz', 'grade', file('noid.json', { summary: 's' })], { envText, fetch: down })), 1);
  assert.equal(await code(runCli(['quiz', 'create', file('bad.json', '{nope')], { envText, fetch: down })), 1);
  assert.equal(await code(runCli(['quiz', 'list'], { envText })), 1);
  assert.equal(await code(runCli(['quiz', 'create', created], { envText: 'PORT=1\n', fetch: down })), 1); // file already gone
  assert.equal(await code(runCli(['quiz', 'create', kept], { envText: 'PORT=1\n', fetch: down })), 3); // no token
});
