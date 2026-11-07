import fs from 'node:fs/promises';
import path from 'node:path';
import { and, asc, eq, ne, sql } from 'drizzle-orm';
import type { Database } from './db.ts';
import type { Logger } from './log.ts';
import { notebooks, type Chapter, type Onboarding } from './schema.ts';
import type { NotebookRow } from './store.ts';
import { GLOBAL_AGENTS, notebookAgents, progressFile, STUDENT_PROFILE } from './study-files.ts';

/** A problem to tell me (or the agent) in plain words, e.g. "There's no chapter 9" */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserError';
  }
}

/** Folder names a slug can't take: notebooks/archived/ holds finished notebooks */
const RESERVED = new Set(['archived', 'new']);

/** Decision 13: the title lowercased, spaces turned into hyphens; accents and other characters dropped */
export function slugify(title: string) {
  const slug = title
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return slug || 'notebook';
}

/** The slug, or slug-2, slug-3… when it's taken */
export function uniqueSlug(base: string, taken: Set<string>) {
  const free = (s: string) => !taken.has(s) && !RESERVED.has(s);
  if (free(base)) return base;
  for (let i = 2; ; i++) if (free(`${base}-${i}`)) return `${base}-${i}`;
}

/** A new notebook's onboarding: waiting for Cornellius to process the material (decision 57) */
export const NEW_ONBOARDING: Onboarding = { stage: 'waiting_material', material: null, lastQuestion: null, conversationIds: [], startedAt: null, doneAt: null, questionSet: 2 };

/** How many key concepts material_ready takes: question 5 explores four or five of them (decisions 59, 66) */
export const MIN_CONCEPTS = 5;
export const MAX_CONCEPTS = 10;

/** The files /notebook new creates (decisions 13–15, 63); the agent fills them in from ingestion and onboarding on */
export function skeletonFiles(title: string, slug: string): Record<string, string> {
  return { 'AGENTS.md': notebookAgents(title, slug), 'progress.md': progressFile(title), 'glossary.md': `# Glossary: ${title}\n` };
}

/** The files at the top of ~/study/ (decision 64), written only when missing */
export const GLOBAL_FILES: Record<string, string> = { 'AGENTS.md': GLOBAL_AGENTS, 'student-profile.md': STUDENT_PROFILE };

/** Most characters (spaces included) a chapter summary in chapters.json may have (decision 65) */
export const MAX_SUMMARY = 500;

export type ChapterEvents = {
  /** After /chapter <n> or set_chapter; firstOpen is true until the pre-quiz offer was sent (preOfferedAt) */
  chapterOpened?: (notebook: NotebookRow, chapter: Chapter, firstOpen: boolean) => Promise<void>;
  /** After /chapter done or set_chapter done; completed when that was the last chapter not done */
  chapterDone?: (notebook: NotebookRow, chapter: Chapter, completed: boolean) => Promise<void>;
};

/** chapters.json, as the agent writes it (decisions 41, 65); summary is missing in older files */
export type ChapterSpec = { n: number; name: string; file: string; summary?: string };

/** Characters as people count them (code points), spaces included */
export const charCount = (text: string) => [...text].length;

/**
 * A chapter file's path inside the notebook folder: relative to material/ (decision 65), or, in older files,
 * relative to the notebook folder (starting with material/). Null when it would leave the folder.
 */
export function chapterPath(notebookDir: string, file: string) {
  if (path.isAbsolute(file)) return null;
  const full = path.resolve(notebookDir, file.startsWith('material/') ? file : path.join('material', file));
  return full.startsWith(path.resolve(notebookDir) + path.sep) ? full : null;
}

/** Validates chapters.json: an array of {n, name, file, summary?} with unique positive integer n; status is never read */
export function parseChaptersJson(text: string): ChapterSpec[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (err) {
    throw new UserError(`chapters.json isn't valid JSON: ${(err as Error).message}`);
  }
  if (!Array.isArray(data)) throw new UserError('chapters.json must be an array of {n, name, file}');
  const seen = new Set<number>();
  return data.map((c, i) => {
    const ok = c && Number.isInteger(c.n) && c.n > 0 && typeof c.name === 'string' && c.name.trim() && typeof c.file === 'string' && c.file.trim();
    if (!ok) throw new UserError(`chapters.json entry ${i + 1} needs n (a positive integer), name and file`);
    if (seen.has(c.n)) throw new UserError(`chapters.json has chapter ${c.n} twice`);
    seen.add(c.n);
    if (c.summary !== undefined && c.summary !== null && typeof c.summary !== 'string') throw new UserError(`chapters.json chapter ${c.n}: summary must be text`);
    const summary = typeof c.summary === 'string' ? c.summary.trim() : '';
    if (charCount(summary) > MAX_SUMMARY) {
      throw new UserError(`chapters.json chapter ${c.n}: the summary has ${charCount(summary)} characters; the most is ${MAX_SUMMARY}, spaces included`);
    }
    return { n: c.n, name: c.name.trim(), file: c.file.trim(), ...(summary ? { summary } : {}) };
  });
}

/** Merges chapters.json into the stored chapters by n: status, dates and (when the file has none) the summary are kept; new ones start todo */
export function mergeChapters(stored: Chapter[], specs: ChapterSpec[]): Chapter[] {
  const old = new Map(stored.map((c) => [c.n, c]));
  return specs
    .map((s) => {
      const prev = old.get(s.n);
      const summary = s.summary ?? prev?.summary;
      return { n: s.n, name: s.name, file: s.file, ...(summary ? { summary } : {}), status: prev?.status ?? 'todo', preOfferedAt: prev?.preOfferedAt ?? null, doneAt: prev?.doneAt ?? null };
    })
    .sort((a, b) => a.n - b.n);
}

/**
 * Notebooks and chapters (decisions 18, 19, 42): one current notebook, an active chapter, chapter status in the DB.
 * Used by the Telegram commands and by the MCP tools, so both follow the same rules and send the same offers.
 */
export function createNotebooks(opts: { db: Database; studyDir: string; log: Logger; events?: ChapterEvents; now?: () => Date }) {
  const { db, studyDir, log, events = {}, now = () => new Date() } = opts;
  const folder = (slug: string) => path.join(studyDir, 'notebooks', slug);

  async function current() {
    return (await db.select().from(notebooks).where(eq(notebooks.current, true)).limit(1))[0] ?? null;
  }

  async function requireCurrent() {
    const nb = await current();
    if (!nb) throw new UserError('No current notebook. Create one with /notebook new <title>, or pick one with /notebook <slug>.');
    return nb;
  }

  async function bySlug(slug: string) {
    return (await db.select().from(notebooks).where(eq(notebooks.slug, slug)).limit(1))[0] ?? null;
  }

  async function saveChapters(id: number, set: Partial<typeof notebooks.$inferInsert>) {
    return (await db.update(notebooks).set(set).where(eq(notebooks.id, id)).returning())[0]!;
  }

  /** Writes files that don't exist yet; existing ones are never overwritten */
  async function writeMissing(dir: string, files: Record<string, string>) {
    for (const [name, content] of Object.entries(files)) {
      await fs.writeFile(path.join(dir, name), content, { flag: 'wx' }).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== 'EEXIST') throw err;
      });
    }
  }

  /** Creates the folder and its files, plus ~/study/AGENTS.md and student-profile.md if they're missing */
  async function writeSkeleton(title: string, slug: string) {
    const dir = folder(slug);
    await fs.mkdir(path.join(dir, 'material', 'chapters'), { recursive: true });
    await writeMissing(dir, skeletonFiles(title, slug));
    await writeMissing(studyDir, GLOBAL_FILES);
    return dir;
  }

  return {
    folder,
    current,
    requireCurrent,
    bySlug,

    async byId(id: number) {
      return (await db.select().from(notebooks).where(eq(notebooks.id, id)).limit(1))[0] ?? null;
    },

    async list() {
      return db.select().from(notebooks).orderBy(asc(notebooks.createdAt), asc(notebooks.id));
    },

    /** Creates the row (as the current notebook) and the folder skeleton */
    async create(title: string) {
      const clean = title.trim().replace(/\s+/g, ' ');
      if (!clean) throw new UserError('Give the notebook a title: /notebook new <title>');
      const taken = new Set((await db.select({ slug: notebooks.slug }).from(notebooks)).map((r) => r.slug));
      const slug = uniqueSlug(slugify(clean), taken);
      const nb = await db.transaction(async (tx) => {
        await tx.update(notebooks).set({ current: false }).where(eq(notebooks.current, true));
        return (await tx.insert(notebooks).values({ slug, title: clean, current: true, onboarding: NEW_ONBOARDING }).returning())[0]!;
      });
      const dir = await writeSkeleton(clean, slug);
      log.info({ notebookId: nb.id, slug, dir }, 'notebook created');
      return nb;
    },

    /** Makes a notebook the current one; null if there's no such slug */
    async switchTo(slug: string) {
      const target = await bySlug(slug);
      if (!target) return null;
      return db.transaction(async (tx) => {
        await tx.update(notebooks).set({ current: false }).where(and(eq(notebooks.current, true), ne(notebooks.id, target.id)));
        return (await tx.update(notebooks).set({ current: true }).where(eq(notebooks.id, target.id)).returning())[0]!;
      });
    },

    /**
     * /chapter <n>: sets the active chapter, turns a todo chapter active, and offers a pre-quiz the first time.
     * `announce` runs before the events, so a command's reply comes before the offer.
     */
    async openChapter(n: number, opts: { announce?: (r: { notebook: NotebookRow; chapter: Chapter }) => Promise<void> } = {}) {
      const nb = await requireCurrent();
      if (!nb.chapters.length) throw new UserError(`${nb.title} has no chapters yet. Ask Cornellius to set up its material.`);
      const chapter = nb.chapters.find((c) => c.n === n);
      if (!chapter) throw new UserError(`There's no chapter ${n} in ${nb.title}. /chapter lists them.`);
      const chapters = nb.chapters.map((c) => (c.n === n && c.status === 'todo' ? { ...c, status: 'active' as const } : c));
      const updated = await saveChapters(nb.id, { activeChapter: n, chapters });
      const opened = updated.chapters.find((c) => c.n === n)!;
      const firstOpen = !opened.preOfferedAt;
      log.info({ notebookId: nb.id, chapter: n, firstOpen }, 'chapter opened');
      await opts.announce?.({ notebook: updated, chapter: opened });
      await events.chapterOpened?.(updated, opened, firstOpen);
      return { notebook: updated, chapter: opened, firstOpen };
    },

    /** /chapter done: the active chapter is done; when every chapter is done, the notebook is completed */
    async finishChapter(opts: { announce?: (r: { notebook: NotebookRow; chapter: Chapter; completed: boolean }) => Promise<void> } = {}) {
      const nb = await requireCurrent();
      const chapter = nb.chapters.find((c) => c.n === nb.activeChapter);
      if (!chapter) throw new UserError('No active chapter. Set one with /chapter <n>.');
      if (chapter.status === 'done') throw new UserError(`Chapter ${chapter.n} is already done.`);
      const chapters = nb.chapters.map((c) => (c.n === chapter.n ? { ...c, status: 'done' as const, doneAt: now().toISOString() } : c));
      const completed = chapters.every((c) => c.status === 'done');
      const updated = await saveChapters(nb.id, { chapters, ...(completed ? { status: 'completed' as const } : {}) });
      const done = updated.chapters.find((c) => c.n === chapter.n)!;
      log.info({ notebookId: nb.id, chapter: chapter.n, completed }, 'chapter done');
      await opts.announce?.({ notebook: updated, chapter: done, completed });
      await events.chapterDone?.(updated, done, completed);
      return { notebook: updated, chapter: done, completed };
    },

    /** Records that the pre-quiz offer went out, so it's only offered once */
    async markPreOffered(notebookId: number, n: number) {
      const nb = (await db.select().from(notebooks).where(eq(notebooks.id, notebookId)).limit(1))[0];
      if (!nb) return;
      const chapters = nb.chapters.map((c) => (c.n === n ? { ...c, preOfferedAt: now().toISOString() } : c));
      await saveChapters(nb.id, { chapters });
    },

    /** Merges a change into a notebook's onboarding state (a missing state starts as NEW_ONBOARDING) */
    async setOnboarding(id: number, patch: Partial<Onboarding>) {
      const base = JSON.stringify(NEW_ONBOARDING);
      const [row] = await db
        .update(notebooks)
        .set({ onboarding: sql`coalesce(${notebooks.onboarding}, ${base}::jsonb) || ${JSON.stringify(patch)}::jsonb` })
        .where(eq(notebooks.id, id))
        .returning();
      return row ?? null;
    },

    /**
     * Why a notebook's material isn't ready for onboarding, or null when it is (decision 58): the agent recorded it
     * with material_ready, the chapters are synced, and every chapter file exists and isn't empty
     */
    async materialProblem(nb: NotebookRow) {
      if (!nb.onboarding?.material) return 'Cornellius hasn\'t marked the material as processed yet.';
      if (!nb.chapters.length) return 'There are no chapters synced yet.';
      for (const c of nb.chapters) {
        const file = chapterPath(folder(nb.slug), c.file);
        if (!file) return `Chapter ${c.n}'s file (${c.file}) is outside the notebook folder.`;
        const size = await fs.stat(file).then((st) => (st.isFile() ? st.size : 0), () => 0);
        if (!size) return `Chapter ${c.n}'s file (${c.file}) is missing or empty.`;
      }
      return null;
    },

    /** sync_notebook: reads material/chapters.json from the notebook folder and merges it into the DB */
    async syncChapters(slug?: string) {
      const nb = slug ? await bySlug(slug) : await requireCurrent();
      if (!nb) throw new UserError(`No notebook called ${slug}.`);
      const file = path.join(folder(nb.slug), 'material', 'chapters.json');
      const text = await fs.readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) => {
        throw new UserError(err.code === 'ENOENT' ? `No ${file} yet.` : `Can't read ${file}: ${err.message}`);
      });
      const chapters = mergeChapters(nb.chapters, parseChaptersJson(text));
      // An active chapter that's gone from the file stops being active
      const activeChapter = chapters.some((c) => c.n === nb.activeChapter) ? nb.activeChapter : null;
      const updated = await saveChapters(nb.id, { chapters, activeChapter });
      log.info({ notebookId: nb.id, chapters: chapters.length }, 'chapters synced');
      return updated;
    },
  };
}

export type Notebooks = ReturnType<typeof createNotebooks>;
