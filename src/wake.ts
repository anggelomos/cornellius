import type { Logger } from './log.ts';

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
 * POSTs wake payloads to the Cornellius Grok bot's webhook routine with its bearer key, one at a time and in order,
 * so a conversation never arrives scrambled. A failure is logged and retried up to 4 times with exponential backoff;
 * when all fail, onGiveUp runs (the service tells me on Telegram, decision 26).
 */
export function createWaker(opts: {
  url: string | undefined;
  key: string | undefined;
  log: Logger;
  onGiveUp?: (payload: WakePayload) => Promise<void>;
  fetch?: typeof fetch;
  retryDelaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}) {
  const { url, key, log, fetch: doFetch = fetch, retryDelaysMs = [2_000, 4_000, 8_000, 16_000], sleep: wait = sleep, timeoutMs = 15_000 } = opts;
  let tail: Promise<void> = Promise.resolve();
  if (!url || !key) log.warn('Grok routine not configured (WEBHOOK_URL / WEBHOOK_KEY empty); wake-ups will fail');

  async function post(payload: WakePayload) {
    if (!url || !key) throw new Error('the Grok routine webhook is not configured');
    const res = await doFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`webhook answered ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
  }

  async function deliver(payload: WakePayload) {
    const ref = { event: payload.event, conversationId: payload.conversation_id, noteId: payload.message?.note_id };
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      if (attempt > 0) {
        log.info({ ...ref, attempt, delayMs: retryDelaysMs[attempt - 1] }, 'wake retry scheduled');
        await wait(retryDelaysMs[attempt - 1]!);
      }
      try {
        await post(payload);
        log.info({ ...ref, attempt }, 'wake delivered');
        return;
      } catch (err) {
        log.warn({ ...ref, attempt, err: (err as Error).message }, 'wake failed');
      }
    }
    log.error({ ...ref, attempts: retryDelaysMs.length + 1 }, 'wake gave up');
    await opts.onGiveUp?.(payload).catch((err) => log.error({ err }, 'could not report the failed wake'));
  }

  /** Queues a payload behind the ones before it; never throws */
  function send(payload: WakePayload) {
    tail = tail.then(() => deliver(payload));
    return tail;
  }

  /** Resolves when every queued payload is delivered or given up (for tests and shutdown) */
  const idle = () => tail;
  return { send, idle };
}

export type Waker = ReturnType<typeof createWaker>;
