import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createNotebooks, mergeChapters, parseChaptersJson, slugify, uniqueSlug, UserError } from '../src/notebooks.ts';
import type { Chapter } from '../src/schema.ts';
import { memLog, testDb, tmpStudyDir } from './helpers.ts';

const at = new Date('2026-11-02T12:00:00Z');

async function setup() {
  const { db } = await testDb();
  const studyDir = tmpStudyDir();
  const events: string[] = [];
  const nbs = createNotebooks({
    db,
    studyDir,
    log: memLog().log,
    now: () => at,
    events: {
      chapterOpened: async (nb, c, first) => void events.push(`opened ${nb.slug} ${c.n} first=${first}`),
      chapterDone: async (nb, c, completed) => void events.push(`done ${nb.slug} ${c.n} completed=${completed}`),
    },
  });
  return { db, studyDir, nbs, events };
}

async function withChapters(s: Awaited<ReturnType<typeof setup>>, count = 3) {
  await s.nbs.create('Designing Data-Intensive Applications');
  const slug = 'designing-data-intensive-applications';
  const specs = Array.from({ length: count }, (_, i) => ({ n: i + 1, name: `Chapter ${i + 1}`, file: `material/chapters/0${i + 1}.md` }));
  fs.writeFileSync(path.join(s.studyDir, 'notebooks', slug, 'material', 'chapters.json'), JSON.stringify(specs));
  return s.nbs.syncChapters();
}

test('slugify: lowercase, hyphens for spaces, accents and symbols dropped', () => {
  assert.equal(slugify('Designing Data-Intensive Applications'), 'designing-data-intensive-applications');
  assert.equal(slugify('  Programación   en   Rust! '), 'programacion-en-rust');
  assert.equal(slugify('C++ & You'), 'c-you');
  assert.equal(slugify('🙂'), 'notebook');
});

test('uniqueSlug adds -2, -3… and skips reserved folder names', () => {
  assert.equal(uniqueSlug('ddia', new Set()), 'ddia');
  assert.equal(uniqueSlug('ddia', new Set(['ddia'])), 'ddia-2');
  assert.equal(uniqueSlug('ddia', new Set(['ddia', 'ddia-2'])), 'ddia-3');
  assert.equal(uniqueSlug('archived', new Set()), 'archived-2');
});

test('parseChaptersJson validates the shape', () => {
  assert.deepEqual(parseChaptersJson('[{"n":1,"name":" Intro ","file":"material/chapters/01-intro.md"}]'), [{ n: 1, name: 'Intro', file: 'material/chapters/01-intro.md' }]);
  assert.throws(() => parseChaptersJson('{'), /isn't valid JSON/);
  assert.throws(() => parseChaptersJson('{}'), /must be an array/);
  assert.throws(() => parseChaptersJson('[{"n":0,"name":"x","file":"y"}]'), /entry 1 needs/);
  assert.throws(() => parseChaptersJson('[{"n":1,"name":"a","file":"a"},{"n":1,"name":"b","file":"b"}]'), /chapter 1 twice/);
});

test('mergeChapters keeps status and dates by number, adds new ones as todo, drops missing ones', () => {
  const stored: Chapter[] = [
    { n: 1, name: 'Old name', file: 'a', status: 'done', preOfferedAt: 'p1', doneAt: 'd1' },
    { n: 2, name: 'Two', file: 'b', status: 'active', preOfferedAt: 'p2', doneAt: null },
    { n: 9, name: 'Gone', file: 'z', status: 'todo', preOfferedAt: null, doneAt: null },
  ];
  assert.deepEqual(mergeChapters(stored, [{ n: 3, name: 'Three', file: 'c' }, { n: 1, name: 'One', file: 'a2' }, { n: 2, name: 'Two', file: 'b' }]), [
    { n: 1, name: 'One', file: 'a2', status: 'done', preOfferedAt: 'p1', doneAt: 'd1' },
    { n: 2, name: 'Two', file: 'b', status: 'active', preOfferedAt: 'p2', doneAt: null },
    { n: 3, name: 'Three', file: 'c', status: 'todo', preOfferedAt: null, doneAt: null },
  ]);
});

test('create: row is current, slug unique, folder skeleton written and never overwritten', async () => {
  const s = await setup();
  const a = await s.nbs.create('  Designing   Data-Intensive Applications ');
  assert.deepEqual([a.slug, a.title, a.current, a.status], ['designing-data-intensive-applications', 'Designing Data-Intensive Applications', true, 'active']);
  const dir = path.join(s.studyDir, 'notebooks', a.slug);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['AGENTS.md', 'glossary.md', 'material', 'progress.md']);
  assert.ok(fs.statSync(path.join(dir, 'material', 'chapters')).isDirectory());
  assert.match(fs.readFileSync(path.join(dir, 'progress.md'), 'utf8'), /^# Designing Data-Intensive Applications\n## Goals and starting point/);
  assert.match(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), /notebook `designing-data-intensive-applications`/);

  fs.writeFileSync(path.join(dir, 'progress.md'), 'mine');
  const b = await s.nbs.create('Designing Data-Intensive Applications');
  assert.equal(b.slug, 'designing-data-intensive-applications-2');
  assert.equal(fs.readFileSync(path.join(dir, 'progress.md'), 'utf8'), 'mine');
  assert.deepEqual((await s.nbs.list()).map((n) => [n.slug, n.current]), [
    ['designing-data-intensive-applications', false],
    ['designing-data-intensive-applications-2', true],
  ]);
  await assert.rejects(s.nbs.create('   '), UserError);
});

test('switchTo makes exactly one notebook current', async () => {
  const s = await setup();
  await s.nbs.create('One');
  await s.nbs.create('Two');
  assert.equal((await s.nbs.switchTo('one'))!.current, true);
  assert.equal((await s.nbs.current())!.slug, 'one');
  assert.equal(await s.nbs.switchTo('nope'), null);
  assert.equal((await s.nbs.current())!.slug, 'one');
});

test('openChapter: active chapter set, todo becomes active, first-open flag until the pre-quiz offer is marked', async () => {
  const s = await setup();
  const nb = await withChapters(s);
  const r = await s.nbs.openChapter(2);
  assert.deepEqual([r.notebook.activeChapter, r.chapter.status, r.firstOpen], [2, 'active', true]);
  await s.nbs.markPreOffered(nb.id, 2);
  const again = await s.nbs.openChapter(2);
  assert.deepEqual([again.firstOpen, again.chapter.preOfferedAt], [false, at.toISOString()]);
  assert.deepEqual(s.events, ['opened designing-data-intensive-applications 2 first=true', 'opened designing-data-intensive-applications 2 first=false']);
  await assert.rejects(s.nbs.openChapter(7), /There's no chapter 7/);
});

test('finishChapter marks done, and the last one completes the notebook', async () => {
  const s = await setup();
  await withChapters(s, 2);
  await assert.rejects(s.nbs.finishChapter(), /No active chapter/);
  await s.nbs.openChapter(1);
  const one = await s.nbs.finishChapter();
  assert.deepEqual([one.chapter.status, one.chapter.doneAt, one.completed, one.notebook.status], ['done', at.toISOString(), false, 'active']);
  await assert.rejects(s.nbs.finishChapter(), /already done/);
  await s.nbs.openChapter(2);
  const two = await s.nbs.finishChapter();
  assert.deepEqual([two.completed, two.notebook.status], [true, 'completed']);
  assert.deepEqual(s.events.filter((e) => e.startsWith('done')), [
    'done designing-data-intensive-applications 1 completed=false',
    'done designing-data-intensive-applications 2 completed=true',
  ]);
});

test('chapter commands need a current notebook and chapters', async () => {
  const s = await setup();
  await assert.rejects(s.nbs.openChapter(1), /No current notebook/);
  await s.nbs.create('Empty');
  await assert.rejects(s.nbs.openChapter(1), /has no chapters yet/);
  await assert.rejects(s.nbs.syncChapters(), /No .*chapters\.json yet/);
});

test('syncChapters keeps progress and clears an active chapter that disappeared', async () => {
  const s = await setup();
  await withChapters(s, 3);
  await s.nbs.openChapter(3);
  const file = path.join(s.studyDir, 'notebooks', 'designing-data-intensive-applications', 'material', 'chapters.json');
  fs.writeFileSync(file, JSON.stringify([{ n: 1, name: 'One', file: 'x' }, { n: 2, name: 'Two', file: 'y' }]));
  const nb = await s.nbs.syncChapters('designing-data-intensive-applications');
  assert.deepEqual(nb.chapters.map((c) => c.n), [1, 2]);
  assert.equal(nb.activeChapter, null);
});
