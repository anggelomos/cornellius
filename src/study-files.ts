import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * The Markdown files in ~/study/ (decisions 13–15, 63–65). The service writes them only when they're missing,
 * and upgrades older ones without losing what's in them: a file still exactly as an earlier skeleton wrote it is
 * replaced by the current template; any other file only gets the template's missing sections, in template order.
 */

/** ~/study/AGENTS.md: how to teach this student, across notebooks (decision 64) */
export const GLOBAL_AGENTS = `## Files                   (paths relative to ~/study/)
- student-profile.md: factual background the student has shared (proposed)
- notebooks/<slug>/: one folder per active notebook; its AGENTS.md has the detailed layout
- notebooks/archived/: finished notebooks

# Teaching approach              (all notebooks; updated over time from real interactions)
## What works
- <pattern>  [obs: notes …] | [hyp]
## Avoid                   (what the tutor shouldn't do)
- ...
## Constraints             (only if it holds across subjects)
- ...
`;

/** ~/study/student-profile.md: facts the student shared, as trimmed by the user (decision 64) */
export const STUDENT_PROFILE = `# Student profile          (instructor POV; facts the student shared, updated over time)
(draft candidates to trim by hand; all optional, leave unknown or inapplicable out; no inferences, teaching hypotheses go in AGENTS.md)
## Basic information
- Preferred name:
- Preferred language for explanations:
- Industry / domain:
## Education
- Study fields:
  - ...
## Skills and tools
- Technical skills:
  - ...
- Tools / software used daily:
  - ...
- Other relevant skills:
  -...
## Interests
- Interests / hobbies:
  - ...
- Long-term learning aspirations:
  - ...
- Favorite authors, creators or sources:
  - ...
`;

/** notebooks/<slug>/AGENTS.md (decision 63) */
export const notebookAgents = (title: string, slug: string) => `# ${title}
## Fact sheet              (draft candidates to trim by hand; all optional per material type, leave unknown blank, facts about the material only)
- Title:
- Type:                    (book, course, video, paper, docs…)
- Subject:
- Author / instructor:
- Platform:
- Source URL:
- Language:
## Material overview       (proposed; written by Cornellius once ingestion is done)
<one short paragraph: subject, scope and main themes of the material as a whole; per-chapter summaries stay in chapters.json>
## Files                   (paths relative to this folder; read progress.md first)
- progress.md: why they're taking it, main concepts, prior knowledge and prerequisites, desired depth, priorities, overall picture, per-chapter knows/gaps/reinforce with quiz scores, recurring gaps, log
- glossary.md: terms from this notebook
- material/: the original source (e.g. the PDF)
- material/chapters.json: chapter index (n, name, file relative to material/, summary of at most 500 characters including spaces)
- material/chapters/: full text of each chapter, one Markdown file per chapter
- ~/study/AGENTS.md, ~/study/student-profile.md: general teaching preferences and student background (all notebooks)
Notes, questions and quizzes are in the database, not on disk: Cornellius MCP tools, notebook ${slug}.
## Material quirks         (the source itself: notation, dense parts, errata)
- ...
## Exceptions to global rules    (only notebook-specific overrides: what the student expects from the tutor here and what to avoid)
- ...
`;

/** notebooks/<slug>/progress.md (decisions 15, 63) */
export const progressFile = (title: string) => `# ${title}
## Why I'm taking it        (instructor POV, e.g. "El estudiante busca…": motivation and concrete application)
- ...
## Main concepts            (core concepts of the material)
- ...
## Prior knowledge and prerequisites   (what they already know, observed understanding of concepts, prerequisites to reinforce)
- ...
## Desired depth            (inferred from onboarding Q1; clarify only if ambiguous, not a fixed question; eight guiding questions)
- ...
## Priorities               (parts of the material to prioritize)
- ...
## Overall picture          (3–5 lines, rewritten after each quiz)
## Chapters
### NN – <name>  [pre x/y · post x/y · status]
- Knows:
  - ...
- Gaps:
  - ...
- Reinforce:
  - ...
## Recurring gaps
- ...
## Log                      (dated one-liners)
`;

/** What earlier skeletons wrote (fef3c3e and before, then a421dff), to recognise files nobody has filled in */
export function legacySkeletons(title: string, slug: string): { agents: string[]; progress: string[] } {
  const db = `- My notes, questions and quizzes are in the database: use the Cornellius MCP tools (\`list_notes\`, \`search_notes\`, \`get_note\`, \`list_quizzes\`, \`query_sql\`) with notebook \`${slug}\`.\n`;
  const material = "- `material/`: the source (e.g. the PDF), the chapter texts in `material/chapters/NN-<name>.md`, and `material/chapters.json` (sync it with the `sync_notebook` tool).\n";
  const head = `# ${title}\n\nIndex for the Cornellius agent: where things are for this notebook. Read \`progress.md\` first.\n\n`;
  const tail = "the overall picture, each chapter's knows / gaps / reinforce, recurring gaps, and a dated log. You keep it up to date; chapter status in the database is the source of truth and `progress.md` mirrors it.\n- `glossary.md`: terms from this notebook.\n";
  return {
    agents: [
      `${head}- \`progress.md\`: why I'm taking it, ${tail}${material}${db}`,
      `${head}- \`progress.md\`: goals and starting point, ${tail}- Onboarding: my answers are notes in the database (the onboarding conversations); never copy them here. \`progress.md\` "Goals and starting point" holds your interpretation for teaching: what you observed (with the note ids that support it) kept apart from tentative hypotheses, and no fixed labels about my ability. General observations about how I learn go in \`~/study/AGENTS.md\`.\n${material}${db}`,
    ],
    progress: [
      `# ${title}\n## Why I'm taking it\n-\n## Overall picture\n## Chapters\n## Recurring gaps\n## Log\n`,
      `# ${title}\n## Goals and starting point\n## Overall picture\n## Chapters\n## Recurring gaps\n## Log\n`,
    ],
  };
}

type Block = { name: string; lines: string[] };

/** A heading's section name: `## Desired depth   (note)` → `desired depth` */
const sectionName = (heading: string) =>
  heading
    .replace(/^#+\s*/, '')
    .replace(/\s\(.*$/, '')
    .trim()
    .toLowerCase();

const TITLE = '\u0000title';

/** Splits Markdown into blocks at `#` and `##` headings (`###` stays inside its section); a leading `# <title>` is the title */
function blocks(text: string, title: string | null): Block[] {
  const out: Block[] = [{ name: '', lines: [] }];
  for (const line of text.replace(/\n$/, '').split('\n')) {
    if (/^#{1,2} /.test(line)) {
      const isTitle = title !== null && out.length === 1 && !out[0]!.lines.some((l) => l.trim()) && line.startsWith('# ');
      out.push({ name: isTitle ? TITLE : sectionName(line), lines: [line] });
    } else out.at(-1)!.lines.push(line);
  }
  return out[0]!.lines.length ? out : out.slice(1);
}

/**
 * Upgrades a file to a template without losing anything: an untouched legacy skeleton becomes the template;
 * otherwise renamed headings get their new name (their content stays), and each missing template section is
 * inserted after the section that precedes it in the template. Returns the text unchanged when nothing is missing.
 */
export function upgradeMarkdown(existing: string, template: string, opts: { title?: string; legacy?: string[]; renames?: Record<string, string> } = {}) {
  if (opts.legacy?.includes(existing)) return template;
  const title = opts.title ?? null;
  const have = blocks(existing, title);
  const headings = have.map((b) => b.lines[0]);
  const want = blocks(template, title);
  const headingOf = new Map(want.map((b) => [b.name, b.lines[0]!]));
  for (const [from, to] of Object.entries(opts.renames ?? {})) {
    const old = have.find((b) => b.name === from);
    if (old && !have.some((b) => b.name === to) && headingOf.has(to)) {
      old.name = to;
      old.lines[0] = headingOf.get(to)!;
    }
  }
  let at = -1;
  let changed = have.some((b, i) => b.lines[0] !== headings[i]);
  for (const section of want) {
    const found = have.findIndex((b) => b.name === section.name);
    if (found >= 0) {
      at = Math.max(at, found);
      continue;
    }
    have.splice(at + 1, 0, { name: section.name, lines: [...section.lines] });
    at += 1;
    changed = true;
  }
  return changed ? `${have.flatMap((b) => b.lines).join('\n')}\n` : existing;
}

/** Renames in progress.md: the Nov 7 heading goes back to "Why I'm taking it", content kept (decision 63) */
export const PROGRESS_RENAMES = { 'goals and starting point': "why i'm taking it" };

export type FileChange = { file: string; action: 'created' | 'replaced skeleton' | 'added sections' | 'unchanged' };

/**
 * Brings ~/study/ up to the current templates (decision 63): creates missing global files, and upgrades each
 * notebook's AGENTS.md and progress.md with upgradeMarkdown. Every file it changes is first copied to
 * ~/study/.backups/<stamp>/. Running it again changes nothing.
 */
export async function upgradeStudyDir(studyDir: string, notebooks: { slug: string; title: string }[], opts: { dryRun?: boolean; stamp?: string } = {}) {
  const stamp = opts.stamp ?? new Date().toISOString().replace(/[:.]/g, '-');
  const changes: FileChange[] = [];
  const read = (file: string) => fs.readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) => (err.code === 'ENOENT' ? null : Promise.reject(err)));

  async function apply(file: string, next: (old: string | null) => { text: string; action: FileChange['action'] }) {
    const old = await read(file);
    const { text, action } = next(old);
    const rel = path.relative(studyDir, file);
    changes.push({ file: rel, action });
    if (opts.dryRun || action === 'unchanged') return;
    if (old !== null) {
      const backup = path.join(studyDir, '.backups', stamp, rel);
      await fs.mkdir(path.dirname(backup), { recursive: true });
      await fs.writeFile(backup, old, { flag: 'wx' });
      await fs.writeFile(file, text);
    } else await fs.writeFile(file, text, { flag: 'wx' });
  }

  const created = (template: string) => (old: string | null) => (old === null ? { text: template, action: 'created' as const } : { text: old, action: 'unchanged' as const });
  await apply(path.join(studyDir, 'AGENTS.md'), (old) => (old === null ? created(GLOBAL_AGENTS)(old) : merged(old, GLOBAL_AGENTS, {})));
  await apply(path.join(studyDir, 'student-profile.md'), created(STUDENT_PROFILE));

  for (const nb of notebooks) {
    const dir = path.join(studyDir, 'notebooks', nb.slug);
    if (!(await fs.stat(dir).then((s) => s.isDirectory(), () => false))) continue;
    const legacy = legacySkeletons(nb.title, nb.slug);
    await apply(path.join(dir, 'AGENTS.md'), (old) => (old === null ? created(notebookAgents(nb.title, nb.slug))(old) : merged(old, notebookAgents(nb.title, nb.slug), { title: nb.title, legacy: legacy.agents })));
    await apply(path.join(dir, 'progress.md'), (old) =>
      old === null ? created(progressFile(nb.title))(old) : merged(old, progressFile(nb.title), { title: nb.title, legacy: legacy.progress, renames: PROGRESS_RENAMES }),
    );
  }
  return changes;
}

function merged(old: string, template: string, opts: Parameters<typeof upgradeMarkdown>[2]) {
  const text = upgradeMarkdown(old, template, opts);
  const action: FileChange['action'] = text === old ? 'unchanged' : opts?.legacy?.includes(old) ? 'replaced skeleton' : 'added sections';
  return { text, action };
}
