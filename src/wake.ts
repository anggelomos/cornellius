import type { Logger } from './log.ts';
import { createWakeTargets, type WakeTarget, type WakeTargets } from './wake-targets.ts';

/** What I get on Telegram when the agent can't be reached after every retry */
export const WAKE_FAILED_TEXT = "⚠️ I couldn't reach Cornellius just now. Your note is saved; try @ again in a bit.";

export type WakeEvent = 'message' | 'onboarding' | 'help' | 'conversation_ended' | 'create_pre_chapter_quiz' | 'create_post_chapter_quiz' | 'quiz_submitted';

/** The minimal wake payload (decision 26); the agent pulls everything else through MCP and ~/study/ */
export type WakePayload = {
  event: WakeEvent;
  conversation_id: string | null;
  /** The message that woke the agent, for `message` */
  message: { note_id: number; type: string; text: string; title?: string } | null;
  /** The note that message replies to, if any */
  replied_to: { note_id: number; type: string; text: string; title?: string } | null;
  notebook: { slug: string; name: string; folder: string } | null;
  active_chapter: { n: number; name: string } | null;
  /** quiz_submitted and the quiz events */
  quiz?: { id?: number; chapter: number; kind: 'pre' | 'post' };
  /** The onboarding event, and every message event in an onboarding conversation (decisions 57–61) */
  onboarding?: OnboardingField;
  /** "help" on the help event and on every message and conversation_ended of a /help conversation (decision 70) */
  mode?: 'help';
  /** conversation_ended: why it ended */
  reason?: 'stop' | 'idle' | 'new_conversation';
  sent_at: string;
};

export type OnboardingField = {
  /** start: the service just sent the intro and Q1; resume: /onboarding after a pause; answer: a message of mine */
  phase: 'start' | 'resume' | 'answer';
  stage: 'waiting_material' | 'active' | 'paused' | 'done';
  /** 8: the guiding questions are numbered 1–8, the concept questions are all 5 (decision 66) */
  question_count: number;
  /** The guiding question (1–8) asked last, as recorded with onboarding_progress */
  last_question: number | null;
  /** From material_ready, for question 5 (the concepts) */
  key_concepts: string[];
  /** Every conversation of this onboarding, oldest first: my earlier answers are the notes in them */
  conversation_ids: string[];
  /** start only: Q1, which the service already sent */
  first_question?: string;
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * POSTs wake payloads to a Cornellius Grok bot's webhook routine with its bearer key: the notebook's sub-bot when
 * NOTEBOOK_BOTS maps it, else the default one (decision 75). Each target gets its payloads one at a time and in order,
 * so a conversation never arrives scrambled; targets don't wait for each other. A failure is logged and retried up to
 * 4 times with exponential backoff; when all fail, onGiveUp runs (the service tells me on Telegram, decision 26).
 */
export function createWaker(opts: {
  /** The default webhook, used when targets isn't given */
  url?: string | undefined;
  key?: string | undefined;
  targets?: WakeTargets;
  log: Logger;
  onGiveUp?: (payload: WakePayload) => Promise<void>;
  fetch?: typeof fetch;
  retryDelaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}) {
  const { log, fetch: doFetch = fetch, retryDelaysMs = [2_000, 4_000, 8_000, 16_000], sleep: wait = sleep, timeoutMs = 15_000 } = opts;
  const targets = opts.targets ?? createWakeTargets({ url: opts.url, key: opts.key });
  /** One queue per target (by name), so a slow or failing bot never holds up another one's wakes */
  const tails = new Map<string, Promise<void>>();
  const fallback = targets.resolveWakeTarget(undefined);
  if (!fallback.url || !fallback.key) log.warn('Grok routine not configured (WEBHOOK_URL / WEBHOOK_KEY empty); wake-ups to the default bot will fail');

  async function post(target: WakeTarget, payload: WakePayload) {
    const { url, key } = target;
    if (!url || !key) throw new Error('the Grok routine webhook is not configured');
    const res = await doFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`webhook answered ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
  }

  async function deliver(target: WakeTarget, payload: WakePayload) {
    const ref = { event: payload.event, conversationId: payload.conversation_id, noteId: payload.message?.note_id, target: target.name };
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      if (attempt > 0) {
        log.info({ ...ref, attempt, delayMs: retryDelaysMs[attempt - 1] }, 'wake retry scheduled');
        await wait(retryDelaysMs[attempt - 1]!);
      }
      try {
        await post(target, payload);
        log.info({ ...ref, attempt }, 'wake delivered');
        return;
      } catch (err) {
        log.warn({ ...ref, attempt, err: (err as Error).message }, 'wake failed');
      }
    }
    log.error({ ...ref, attempts: retryDelaysMs.length + 1 }, 'wake gave up');
    await opts.onGiveUp?.(payload).catch((err) => log.error({ err }, 'could not report the failed wake'));
  }

  /**
   * Queues a payload behind the ones before it for the same target; never throws. The target is the bot of notebook
   * `route` (a slug; null for none) when it's given, else of the payload's own notebook
   */
  function send(payload: WakePayload, route?: string | null) {
    const target = targets.resolveWakeTarget(route === undefined ? payload.notebook?.slug : route);
    const tail = (tails.get(target.name) ?? Promise.resolve()).then(() => deliver(target, payload));
    tails.set(target.name, tail);
    return tail;
  }

  /** Resolves when every queued payload is delivered or given up (for tests and shutdown) */
  const idle = async () => {
    let pending: Promise<void>[] = [];
    // A delivery can queue another (onGiveUp); wait until the queues stop changing
    while (pending.length !== tails.size || pending.some((p, i) => p !== [...tails.values()][i])) {
      pending = [...tails.values()];
      await Promise.all(pending);
    }
  };
  return { send, idle };
}

export type Waker = ReturnType<typeof createWaker>;
