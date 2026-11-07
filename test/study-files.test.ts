import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  GLOBAL_AGENTS,
  legacySkeletons,
  notebookAgents,
  PROGRESS_RENAMES,
  progressFile,
  STUDENT_PROFILE,
  upgradeMarkdown,
  upgradeStudyDir,
} from '../src/study-files.ts';
import { tmpStudyDir } from './helpers.ts';

const headings = (text: string) => text.split('\n').filter((l) => /^#{1,3} /.test(l)).map((l) => l.replace(/\s{2,}\(.*$/, ''));

test('the templates are the approved ones: eight-question depth note, no removed profile candidates', () => {
  assert.deepEqual(headings(progressFile('Book')), [
    '# Book', "## Why I'm taking it", '## Main concepts', '## Prior knowledge and prerequisites', '## Desired depth', '## Priorities',
    '## Overall picture', '## Chapters', '### NN – <name>  [pre x/y · post x/y · status]', '## Recurring gaps', '## Log',
  ]);
  assert.match(progressFile('Book'), /inferred from onboarding Q1; clarify only if ambiguous, not a fixed question; eight guiding questions/);
  assert.deepEqual(headings(STUDENT_PROFILE), ['# Student profile', '## Basic information', '## Education', '## Skills and tools', '## Interests']);
  assert.match(STUDENT_PROFILE, /^- Industry \/ domain:$/m);
  assert.equal(STUDENT_PROFILE.match(/^- [^ ].*:$/gm)!.length, 10);
  assert.deepEqual(headings(GLOBAL_AGENTS), ['## Files', '# Teaching approach', '## What works', '## Avoid', '## Constraints']);
  assert.deepEqual(headings(notebookAgents('Book', 'book')), ['# Book', '## Fact sheet', '## Material overview', '## Files', '## Material quirks', '## Exceptions to global rules']);
  assert.match(notebookAgents('Book', 'book'), /Cornellius MCP tools, notebook book\.\n/);
});

test('an untouched skeleton from either earlier version becomes the template', () => {
  const old = legacySkeletons('Book', 'book');
  for (const text of old.progress) assert.equal(upgradeMarkdown(text, progressFile('Book'), { title: 'Book', legacy: old.progress, renames: PROGRESS_RENAMES }), progressFile('Book'));
  for (const text of old.agents) assert.equal(upgradeMarkdown(text, notebookAgents('Book', 'book'), { title: 'Book', legacy: old.agents }), notebookAgents('Book', 'book'));
});

test('a filled-in progress.md keeps everything: Goals and starting point becomes Why I\'m taking it, missing sections are added in order', () => {
  const filled = `# Book
## Goals and starting point
- El estudiante busca diseñar sistemas que escalen [obs: notas 40, 41]
- Puede que prefiera ejemplos de su trabajo [hyp]
## Overall picture
Knows the basics of logs.
## Chapters
### 01 – Intro  [pre 3/5 · post – · active]
- Knows:
  - append-only logs
## Recurring gaps
- indexes
## Log
- 2026-11-07 pre-quiz ch1 3/5
## My own extra section
keep me
`;
  const once = upgradeMarkdown(filled, progressFile('Book'), { title: 'Book', renames: PROGRESS_RENAMES });
  assert.deepEqual(headings(once), [
    '# Book', "## Why I'm taking it", '## Main concepts', '## Prior knowledge and prerequisites', '## Desired depth', '## Priorities',
    '## Overall picture', '## Chapters', '### 01 – Intro  [pre 3/5 · post – · active]', '## Recurring gaps', '## Log', '## My own extra section',
  ]);
  for (const line of filled.split('\n').filter((l) => l && !l.startsWith('## Goals'))) assert.ok(once.includes(line), line);
  assert.match(once, /## Why I'm taking it {8}\(instructor POV.*\n- El estudiante busca diseñar sistemas que escalen \[obs: notas 40, 41\]\n- Puede que prefiera/);
  assert.equal(upgradeMarkdown(once, progressFile('Book'), { title: 'Book', renames: PROGRESS_RENAMES }), once);
});

test('both old and new headings present: nothing is renamed or lost', () => {
  const both = `# Book\n## Why I'm taking it\n- a\n## Goals and starting point\n- b\n## Main concepts\n## Prior knowledge and prerequisites\n## Desired depth\n## Priorities\n## Overall picture\n## Chapters\n## Recurring gaps\n## Log\n`;
  assert.equal(upgradeMarkdown(both, progressFile('Book'), { title: 'Book', renames: PROGRESS_RENAMES }), both);
});

test('upgradeStudyDir: creates the global files, replaces skeletons, merges filled files, backs up what it changes, and is idempotent', async () => {
  const dir = tmpStudyDir();
  const nb = (slug: string) => path.join(dir, 'notebooks', slug);
  for (const slug of ['plain', 'filled']) fs.mkdirSync(nb(slug), { recursive: true });
  fs.writeFileSync(path.join(nb('plain'), 'progress.md'), legacySkeletons('Plain', 'plain').progress[0]!);
  fs.writeFileSync(path.join(nb('plain'), 'AGENTS.md'), legacySkeletons('Plain', 'plain').agents[1]!);
  const filledAgents = '# Filled\nMy own index notes.\n## Material quirks\n- uses ≈ for estimates\n';
  fs.writeFileSync(path.join(nb('filled'), 'AGENTS.md'), filledAgents);
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '## Files\n- custom\n# Teaching approach\n## What works\n- worked examples [obs: notes 3]\n');
  const list = [{ slug: 'plain', title: 'Plain' }, { slug: 'filled', title: 'Filled' }, { slug: 'gone', title: 'Gone' }];

  assert.deepEqual(await upgradeStudyDir(dir, list, { dryRun: true, stamp: 'dry' }), await upgradeStudyDir(dir, list, { dryRun: true, stamp: 'dry' }));
  assert.ok(!fs.existsSync(path.join(dir, '.backups')));

  const changes = await upgradeStudyDir(dir, list, { stamp: 's1' });
  assert.deepEqual(changes.map((c) => [c.file, c.action]), [
    ['AGENTS.md', 'added sections'],
    ['student-profile.md', 'created'],
    ['notebooks/plain/AGENTS.md', 'replaced skeleton'],
    ['notebooks/plain/progress.md', 'replaced skeleton'],
    ['notebooks/filled/AGENTS.md', 'added sections'],
    ['notebooks/filled/progress.md', 'created'],
  ]);
  assert.equal(fs.readFileSync(path.join(nb('plain'), 'progress.md'), 'utf8'), progressFile('Plain'));
  const global = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
  assert.match(global, /^## Files\n- custom\n# Teaching approach\n## What works\n- worked examples \[obs: notes 3\]\n## Avoid/);
  const agents = fs.readFileSync(path.join(nb('filled'), 'AGENTS.md'), 'utf8');
  assert.match(agents, /^# Filled\nMy own index notes\.\n## Fact sheet/);
  assert.match(agents, /## Material quirks\n- uses ≈ for estimates\n## Exceptions to global rules/);
  assert.equal(fs.readFileSync(path.join(dir, '.backups', 's1', 'notebooks', 'filled', 'AGENTS.md'), 'utf8'), filledAgents);
  assert.ok(!fs.existsSync(path.join(dir, '.backups', 's1', 'student-profile.md')));

  const again = await upgradeStudyDir(dir, list, { stamp: 's2' });
  assert.ok(again.every((c) => c.action === 'unchanged'));
  assert.ok(!fs.existsSync(path.join(dir, '.backups', 's2')));
});
