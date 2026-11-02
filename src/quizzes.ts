import { and, asc, eq, isNotNull, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { Database } from './db.ts';
import type { HubClient } from './hub.ts';
import type { Logger } from './log.ts';
import { UserError, type Notebooks } from './notebooks.ts';
import { loadTemplate, renderQuizPage, type QuizPageData } from './quiz-page.ts';
import { quizItems, quizzes } from './schema.ts';
import type { NotebookRow } from './store.ts';

/** The agent's create file (decision 48) */
export const createInput = z.object({
  notebook: z.string().min(1),
  chapter: z.number().int().positive(),
  kind: z.enum(['pre', 'post']),
  questions: z
    .array(z.object({ question: z.string().trim().min(1).max(2000), concept: z.string().trim().min(1).max(200) }))
    .min(5, 'a quiz has 5 to 10 questions')
    .max(10, 'a quiz has 5 to 10 questions'),
});

/** The agent's grade file (decision 48); a score in it is ignored: the service computes it (decision 50) */
export const gradeInput = z.object({
  quiz_id: z.number().int().positive(),
  summary: z.string().trim().min(1).max(5000),
  items: z.array(z.object({ id: z.number().int().positive(), verdict: z.enum(['correct', 'partial', 'wrong']), feedback: z.string().trim().min(1).max(3000) })).min(1),
});

const POINTS = { correct: 1, partial: 0.5, wrong: 0 } as const;

/** correct = 1, partial = 0.5, wrong = 0, averaged, rounded to 3 decimals (decision 50) */
export function quizScore(verdicts: (keyof typeof POINTS)[]) {
  return Math.round((verdicts.reduce((sum, v) => sum + POINTS[v], 0) / verdicts.length) * 1000) / 1000;
}

/** zod problems as one readable line */
export function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  const issues = r.error.issues.map((i) => `${i.path.join('.') || what}: ${i.message}`).join('; ');
  throw new UserError(`Invalid ${what}: ${issues}`);
}

const kindName = (kind: 'pre' | 'post') => (kind === 'pre' ? 'Pre-quiz' : 'Post-quiz');

/**
 * Quizzes, written only by the service (decisions 24, 34, 40, 50): create writes the rows, publishes the page on
 * artifact-hub, sends me the link and starts the waiter; grade saves the verdicts, computes the score and shows the
 * results on the same page.
 */
export function createQuizService(deps: {
  db: Database;
  notebooks: Pick<Notebooks, 'bySlug' | 'byId'>;
  hub: Pick<HubClient, 'create' | 'update'>;
  /** Sends the link as a bot_message */
  sendLink: (text: string) => Promise<void>;
  /** Starts the long-poll wait for my answers (step 18) */
  watch: (quiz: { id: number; artifactId: string }) => void;
  templateDir: string | undefined;
  log: Logger;
}) {
  const { db, notebooks, hub, log } = deps;

  async function pageData(quizId: number, nb: NotebookRow): Promise<QuizPageData> {
    const [quiz] = await db.select().from(quizzes).where(eq(quizzes.id, quizId));
    const items = await db.select().from(quizItems).where(eq(quizItems.quizId, quizId)).orderBy(asc(quizItems.position));
    const chapter = nb.chapters.find((c) => c.n === quiz!.chapter);
    const graded = quiz!.gradedAt !== null && quiz!.score !== null;
    return {
      quiz_id: quiz!.id,
      title: `${kindName(quiz!.kind)}: ${chapter ? `${chapter.n}. ${chapter.name}` : `chapter ${quiz!.chapter}`}`,
      kind: quiz!.kind,
      notebook: { slug: nb.slug, title: nb.title },
      chapter: { n: quiz!.chapter, name: chapter?.name ?? '' },
      questions: items.map((i) => ({ id: i.id, position: i.position, question: i.question, field: `q${i.id}` })),
      results: graded
        ? {
            score: quiz!.score!,
            summary: quiz!.summary ?? '',
            items: items.map((i) => ({ id: i.id, position: i.position, question: i.question, answer: i.answer ?? '', verdict: i.verdict!, feedback: i.feedback ?? '' })),
          }
        : null,
    };
  }

  return {
    async create(raw: unknown) {
      const input = parseOrThrow(createInput, raw, 'quiz file');
      const nb = await notebooks.bySlug(input.notebook);
      if (!nb) throw new UserError(`No notebook called "${input.notebook}".`);
      const chapter = nb.chapters.find((c) => c.n === input.chapter);
      if (!chapter) throw new UserError(`${nb.title} has no chapter ${input.chapter}.`);
      // The template is checked before anything is written
      const template = await loadTemplate(deps.templateDir);

      const { quiz, items } = await db.transaction(async (tx) => {
        const [quiz] = await tx.insert(quizzes).values({ notebookId: nb.id, chapter: input.chapter, kind: input.kind }).returning();
        const items = await tx
          .insert(quizItems)
          .values(input.questions.map((q, i) => ({ quizId: quiz!.id, position: i + 1, question: q.question, conceptTested: q.concept })))
          .returning();
        return { quiz: quiz!, items };
      });

      let artifact;
      try {
        const data = await pageData(quiz.id, nb);
        artifact = await hub.create({ title: `${data.title} · ${nb.title}`.slice(0, 200), project: 'cornellius', type: 'quiz', html: renderQuizPage(template, data), data });
      } catch (err) {
        // A failed publish rolls the quiz back (items cascade)
        await db.delete(quizzes).where(eq(quizzes.id, quiz.id));
        log.error({ err, quizId: quiz.id }, 'quiz publish failed; rows removed');
        throw new UserError(`Publishing the quiz page failed: ${(err as Error).message}`);
      }
      await db.update(quizzes).set({ artifactId: artifact.id, artifactUrl: artifact.url }).where(eq(quizzes.id, quiz.id));
      log.info({ quizId: quiz.id, artifactId: artifact.id, items: items.length }, 'quiz created');

      await deps
        .sendLink(`📝 Your ${kindName(input.kind).toLowerCase()} for chapter ${chapter.n}. ${chapter.name} is ready: ${artifact.url}`)
        .catch((err) => log.error({ err, quizId: quiz.id }, 'quiz link not sent'));
      deps.watch({ id: quiz.id, artifactId: artifact.id });
      return { quiz_id: quiz.id, artifact_id: artifact.id, url: artifact.url, items: items.map((i) => ({ id: i.id, position: i.position })) };
    },

    async grade(quizId: number, raw: unknown) {
      const input = parseOrThrow(gradeInput, raw, 'grade file');
      if (input.quiz_id !== quizId) throw new UserError(`The grade file is for quiz ${input.quiz_id}, not ${quizId}.`);
      const [quiz] = await db.select().from(quizzes).where(eq(quizzes.id, quizId));
      if (!quiz) throw new UserError(`No quiz ${quizId}.`);
      const items = await db.select().from(quizItems).where(eq(quizItems.quizId, quizId)).orderBy(asc(quizItems.position));
      if (!items.some((i) => i.submittedAt)) throw new UserError(`Quiz ${quizId} hasn't been answered yet.`);
      const given = new Map(input.items.map((i) => [i.id, i]));
      const missing = items.filter((i) => !given.has(i.id)).map((i) => i.id);
      const unknown = input.items.filter((i) => !items.some((q) => q.id === i.id)).map((i) => i.id);
      if (missing.length || unknown.length || given.size !== input.items.length) {
        throw new UserError(
          `The grade file must have exactly one entry per item of quiz ${quizId} (${items.map((i) => i.id).join(', ')})` +
            `${missing.length ? `; missing ${missing.join(', ')}` : ''}${unknown.length ? `; not in this quiz ${unknown.join(', ')}` : ''}.`,
        );
      }
      const score = quizScore(input.items.map((i) => i.verdict));
      await db.transaction(async (tx) => {
        for (const i of input.items) await tx.update(quizItems).set({ verdict: i.verdict, feedback: i.feedback }).where(eq(quizItems.id, i.id));
        await tx.update(quizzes).set({ score, summary: input.summary, gradedAt: new Date() }).where(eq(quizzes.id, quizId));
      });
      log.info({ quizId, score }, 'quiz graded');

      // The results go onto the same page; the artifact stays done (a PATCH with new HTML keeps it done)
      let pageUpdated = false;
      if (quiz.artifactId) {
        try {
          const nb = await notebooks.byId(quiz.notebookId);
          const data = await pageData(quizId, nb!);
          await hub.update(quiz.artifactId, { html: renderQuizPage(await loadTemplate(deps.templateDir), data), data });
          pageUpdated = true;
        } catch (err) {
          log.warn({ err, quizId }, 'results not shown on the quiz page');
        }
      }
      const count = (v: string) => input.items.filter((i) => i.verdict === v).length;
      return { quiz_id: quizId, score, correct: count('correct'), partial: count('partial'), wrong: count('wrong'), page_updated: pageUpdated, url: quiz.artifactUrl };
    },

    /** Quizzes still to watch after a restart: published and not graded yet */
    async openQuizzes() {
      return db
        .select({ id: quizzes.id, artifactId: quizzes.artifactId })
        .from(quizzes)
        .where(and(isNotNull(quizzes.artifactId), isNull(quizzes.gradedAt)))
        .orderBy(asc(quizzes.id)) as Promise<{ id: number; artifactId: string }[]>;
    },
  };
}

export type QuizService = ReturnType<typeof createQuizService>;
