import { and, eq, isNull } from 'drizzle-orm';
import type { Database } from './db.ts';
import type { Artifact, HubClient } from './hub.ts';
import type { Logger } from './log.ts';
import { quizItems, quizzes } from './schema.ts';

type Watched = { id: number; artifactId: string };

/** My answer for one field: the form sends strings; anything else is turned into text */
function answerText(v: unknown) {
  if (v === undefined || v === null) return '';
  if (Array.isArray(v)) return v.map(String).join('\n');
  return typeof v === 'string' ? v : JSON.stringify(v);
}

/** The form's values from the hub's response: {form, values} from a plain form, or values given directly */
export function responseValues(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object') {
    const v = value as { values?: unknown };
    if (v.values && typeof v.values === 'object') return v.values as Record<string, unknown>;
    return value as Record<string, unknown>;
  }
  return {};
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * The quiz waiter (decision 35, step 18): for each open quiz it long-polls artifact-hub until I submit, then saves my
 * answers itself, with no agent in that path, marks the artifact done so the page goes read-only, and wakes the agent
 * with quiz_submitted. Saving is idempotent: answers are written only while no item has them yet.
 */
export function createQuizWaiter(deps: {
  db: Database;
  hub: Pick<HubClient, 'wait' | 'update'>;
  /** Wakes the agent (quiz_submitted) */
  onSubmitted: (quizId: number) => Promise<void>;
  log: Logger;
  pollSeconds?: number;
  /** Waits after a hub error, growing up to the last one */
  errorDelaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
}) {
  const { db, hub, log, pollSeconds = 55, errorDelaysMs = [5_000, 10_000, 20_000, 40_000, 60_000], sleep: wait = sleep } = deps;
  const watching = new Map<number, Promise<void>>();
  let stopped = false;

  /** Writes my answers once; true when this call saved them */
  async function save(quizId: number, response: NonNullable<Artifact['response']>) {
    const values = responseValues(response.value);
    const submittedAt = new Date(response.submittedAt);
    return db.transaction(async (tx) => {
      const items = await tx.select().from(quizItems).where(eq(quizItems.quizId, quizId)).for('update');
      if (items.some((i) => i.submittedAt)) return false;
      for (const item of items) {
        await tx
          .update(quizItems)
          .set({ answer: answerText(values[`q${item.id}`]), submittedAt })
          .where(and(eq(quizItems.id, item.id), isNull(quizItems.submittedAt)));
      }
      return true;
    });
  }

  async function run(q: Watched) {
    let errors = 0;
    while (!stopped) {
      let artifact: Artifact;
      try {
        artifact = await hub.wait(q.artifactId, pollSeconds);
        errors = 0;
      } catch (err) {
        if ((err as { status?: number }).status === 404) {
          log.warn({ quizId: q.id, artifactId: q.artifactId }, 'quiz artifact is gone; stopped waiting');
          return;
        }
        const delay = errorDelaysMs[Math.min(errors++, errorDelaysMs.length - 1)]!;
        log.warn({ quizId: q.id, err: (err as Error).message, delayMs: delay }, 'quiz wait failed; retrying');
        await wait(delay);
        continue;
      }

      if (artifact.response && (artifact.status === 'responded' || artifact.status === 'done')) {
        try {
          const saved = await save(q.id, artifact.response);
          if (artifact.status !== 'done') await hub.update(q.artifactId, { status: 'done' });
          if (saved) {
            log.info({ quizId: q.id, submittedAt: artifact.response.submittedAt }, 'quiz answers saved');
            await deps.onSubmitted(q.id);
          } else {
            log.info({ quizId: q.id }, 'quiz answers were already saved');
          }
          return;
        } catch (err) {
          const delay = errorDelaysMs[Math.min(errors++, errorDelaysMs.length - 1)]!;
          log.error({ quizId: q.id, err: (err as Error).message, delayMs: delay }, 'saving quiz answers failed; retrying');
          await wait(delay);
          continue;
        }
      }
      if (artifact.expired) {
        log.warn({ quizId: q.id, artifactId: q.artifactId }, 'quiz artifact expired before an answer; stopped waiting');
        return;
      }
      if (artifact.status === 'done') {
        log.info({ quizId: q.id }, 'quiz artifact is done without an answer; stopped waiting');
        return;
      }
      // Time's up with no answer yet: wait again
    }
  }

  return {
    /** Starts waiting for a quiz (once per quiz) */
    watch(q: Watched) {
      if (stopped || watching.has(q.id)) return;
      log.info({ quizId: q.id, artifactId: q.artifactId }, 'waiting for quiz answers');
      const job = run(q)
        .catch((err) => log.error({ quizId: q.id, err }, 'quiz waiter crashed'))
        .finally(() => watching.delete(q.id));
      watching.set(q.id, job);
    },
    watching: () => [...watching.keys()],
    /** Resolves when every wait has finished (for tests) */
    idle: async () => {
      while (watching.size) await Promise.allSettled([...watching.values()]);
    },
    /** Shutdown: no new waits; the ones in flight end with their long poll */
    stop() {
      stopped = true;
    },
  };
}

export type QuizWaiter = ReturnType<typeof createQuizWaiter>;
