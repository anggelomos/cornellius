import type { Logger } from './log.ts';
import type { NoteRow, Store } from './store.ts';

/** Note types that get a short title (decision 6); notes, agent replies and bot messages don't */
export const TITLED_TYPES = new Set<NoteRow['type']>(['concept', 'action', 'question']);

/** The small model behind titles; kept tiny so the model is a config change */
export type TitleModel = { title(type: string, body: string): Promise<string> };

const SYSTEM_PROMPT =
  'You write titles for study notes. Reply with only the title: 2 to 8 words, in the language of the note, ' +
  'no quotes, no trailing period, no emoji.';

/** One clean line of at most 80 characters, or empty */
export function cleanTitle(raw: string) {
  const line = raw.trim().split('\n')[0]!.trim();
  const unquoted = line.replace(/^title:\s*/i, '').replace(/^["'“”‘’«»`*]+|["'“”‘’«»`*]+$/g, '');
  const stripped = unquoted.replace(/\.+$/, '').trim();
  return stripped.length > 80 ? `${stripped.slice(0, 79).trimEnd()}…` : stripped;
}

/** MiMo v2.6 Pro (or any model) through OpenRouter's chat completions API */
export function createOpenRouterModel(opts: { apiKey: string; model: string; fetch?: typeof fetch; timeoutMs?: number }): TitleModel {
  const { apiKey, model, fetch: doFetch = fetch, timeoutMs = 20_000 } = opts;
  return {
    async title(type, body) {
      const res = await doFetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', 'X-Title': 'Cornellius' },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: `A ${type} note:\n\n${body}` },
          ],
          max_tokens: 400,
          temperature: 0.2,
          // A title needs no visible reasoning; keep any the model does out of the answer
          reasoning: { effort: 'low', exclude: true },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const data = (await res.json().catch(() => ({}))) as { choices?: { message?: { content?: string } }[]; error?: { message?: string } };
      if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${data.error?.message ?? res.statusText}`);
      const title = cleanTitle(data.choices?.[0]?.message?.content ?? '');
      if (!title) throw new Error('OpenRouter returned an empty title');
      return title;
    },
  };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Writes titles in the background, after the note is saved. A failure leaves the title empty and is retried up to
 * 4 times with exponential backoff (decision 6). A title is only written while the note still has the text it was
 * made from, so an edit in the meantime wins.
 */
export function createTitler(opts: {
  model: TitleModel | null;
  store: Pick<Store, 'setTitle' | 'untitledSince'>;
  log: Logger;
  /** Waits before each retry: 2, 4, 8, 16 s by default */
  retryDelaysMs?: number[];
  sleep?: (ms: number) => Promise<void>;
}) {
  const { model, store, log, retryDelaysMs = [2_000, 4_000, 8_000, 16_000], sleep: wait = sleep } = opts;
  const running = new Set<Promise<void>>();
  if (!model) log.warn('no title model configured (OPENROUTER_API_KEY empty); titles stay empty');

  async function run(note: Pick<NoteRow, 'id' | 'type' | 'body'>) {
    for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
      if (attempt > 0) {
        log.info({ noteId: note.id, attempt, delayMs: retryDelaysMs[attempt - 1] }, 'title retry scheduled');
        await wait(retryDelaysMs[attempt - 1]!);
      }
      try {
        const title = await model!.title(note.type, note.body);
        const written = await store.setTitle(note.id, note.body, title);
        log.info({ noteId: note.id, written }, written ? 'title written' : 'title dropped: the note changed');
        return;
      } catch (err) {
        log.warn({ noteId: note.id, attempt, err: (err as Error).message }, 'title failed');
      }
    }
    log.error({ noteId: note.id, attempts: retryDelaysMs.length + 1 }, 'title gave up; it stays empty');
  }

  /** Starts a title for the note if its type gets one and I didn't type one; never throws and never blocks the caller */
  function queue(note: Pick<NoteRow, 'id' | 'type' | 'body'> & { title?: string | null }) {
    if (!model || !TITLED_TYPES.has(note.type) || note.title || !note.body.trim()) return;
    const job = run(note).finally(() => running.delete(job));
    running.add(job);
  }

  /** On startup: notes from the last 24 h that should have a title and don't get one more round (decision 46) */
  async function resume(now = new Date()) {
    if (!model) return 0;
    const notes = await store.untitledSince(new Date(now.getTime() - 24 * 3600_000), [...TITLED_TYPES]);
    for (const note of notes) queue(note);
    if (notes.length) log.info({ count: notes.length }, 'resuming titles');
    return notes.length;
  }

  /** Resolves when every title started so far is finished (for tests and shutdown) */
  const idle = async () => {
    while (running.size) await Promise.allSettled([...running]);
  };

  return { queue, resume, idle };
}

export type Titler = ReturnType<typeof createTitler>;
