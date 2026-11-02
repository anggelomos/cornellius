import { randomUUID } from 'node:crypto';
import type { Logger } from './log.ts';
import type { Notebooks } from './notebooks.ts';
import type { Parsed } from './parse.ts';
import type { NoteRow, NotebookRow, Store } from './store.ts';
import type { WakeEvent, WakePayload, Waker } from './wake.ts';

export const IDLE_MS = 60 * 60_000;

/** The first onboarding question, asked by the service right away so I know onboarding has started (decision 56) */
export const onboardingFirstQuestion = (title: string) => `Why are you taking ${title}, and what do you want to get out of it?`;

/** The onboarding opener: a two-sentence explanation, then the first question */
export const onboardingIntro = (title: string) =>
  `🧭 Quick onboarding for ${title}: Cornellius will ask you a few questions (why you're taking it, your goals, what you already know, ` +
  `time per week) so it can tailor your notes and quizzes. Just reply here, no @ needed, or send /stop to skip it.\n\n` +
  `First question: ${onboardingFirstQuestion(title)}`;
/** The reply to /stop; also how a restart tells a stopped conversation from one still open */
export const STOPPED_TEXT = '👋 Conversation ended.';

type NoteParsed = Extract<Parsed, { kind: 'note' }>;
type Timer = { cancel: () => void };

const defaultSchedule = (fn: () => void, ms: number): Timer => {
  const t = setTimeout(fn, ms);
  return { cancel: () => clearTimeout(t) };
};

const brief = (n: NoteRow) => ({ note_id: n.id, type: n.type, text: n.body });

/**
 * Conversation mode (decisions 10, 26, 46). `@` opens a conversation; while it's open every message of mine is
 * saved by its prefix and forwarded with the conversation id. It ends on /stop or after 60 minutes without a
 * message from me, and the agent then gets conversation_ended. There's no conversations table: the id lives on
 * each note, and the open conversation is held in memory and recovered from the notes after a restart.
 */
export function createConversations(opts: {
  store: Pick<Store, 'getNote' | 'latestConversation'>;
  notebooks: Pick<Notebooks, 'current' | 'folder'>;
  waker: Pick<Waker, 'send'>;
  say: (text: string) => Promise<void>;
  log: Logger;
  idleMs?: number;
  now?: () => Date;
  schedule?: (fn: () => void, ms: number) => Timer;
  newId?: () => string;
}) {
  const { store, notebooks, waker, log, idleMs = IDLE_MS, now = () => new Date(), schedule = defaultSchedule, newId = randomUUID } = opts;
  let open: { id: string; timer: Timer } | null = null;
  /** The last idle ending, which runs from a timer */
  let ending: Promise<void> = Promise.resolve();

  function arm(id: string, ms: number) {
    open?.timer.cancel();
    open = { id, timer: schedule(() => void (ending = end('idle')), ms) };
  }

  /** The payload, about the current notebook unless another one is given */
  async function payload(event: WakeEvent, extra: Partial<WakePayload> & { conversation_id: string | null }, notebook?: NotebookRow): Promise<WakePayload> {
    const nb: NotebookRow | null = notebook ?? (await notebooks.current().catch(() => null));
    const chapter = nb?.chapters.find((c) => c.n === nb.activeChapter);
    return {
      event,
      message: null,
      replied_to: null,
      notebook: nb && { slug: nb.slug, name: nb.title, folder: `${notebooks.folder(nb.slug)}/` },
      active_chapter: chapter ? { n: chapter.n, name: chapter.name } : null,
      sent_at: now().toISOString(),
      ...extra,
    };
  }

  async function end(reason: 'stop' | 'idle' | 'new_conversation') {
    if (!open) return;
    const id = open.id;
    open.timer.cancel();
    open = null;
    log.info({ conversationId: id, reason }, 'conversation ended');
    void waker.send(await payload('conversation_ended', { conversation_id: id, reason }));
  }

  return {
    /** The open conversation's id; outgoing messages carry it */
    current: () => open?.id ?? null,

    /** The conversation id a new note gets: the open one, or a fresh one when this message wakes the agent */
    idFor(parsed: NoteParsed) {
      if (open) return open.id;
      return parsed.wake ? newId() : null;
    },

    /** After a note is saved: opens or extends its conversation and forwards it to the agent */
    async noteSaved(note: NoteRow) {
      if (!note.conversationId) return;
      if (open?.id !== note.conversationId) log.info({ conversationId: note.conversationId, noteId: note.id }, 'conversation opened');
      arm(note.conversationId, idleMs);
      const parent = note.replyTo ? await store.getNote(note.replyTo).catch(() => null) : null;
      void waker.send(await payload('message', { conversation_id: note.conversationId, message: brief(note), replied_to: parent && brief(parent) }));
    },

    /**
     * /notebook new: the onboarding talk is a conversation, so my answers reach the agent. The service opens it with
     * a short explanation and the first question right away; the agent gets that question in the onboarding event,
     * waits for my answer and goes on from there (decision 56).
     */
    async startOnboarding(notebook: NotebookRow) {
      if (open) await end('new_conversation');
      const id = newId();
      arm(id, idleMs);
      log.info({ conversationId: id, notebookId: notebook.id }, 'onboarding conversation opened');
      await opts.say(onboardingIntro(notebook.title));
      void waker.send(await payload('onboarding', { conversation_id: id, onboarding: { first_question: onboardingFirstQuestion(notebook.title) } }, notebook));
    },

    /**
     * Quiz events (create_*_chapter_quiz, quiz_submitted) go out with the open conversation's id, if any, about the
     * quiz's notebook (which may not be the current one any more)
     */
    async event(event: Exclude<WakeEvent, 'message' | 'onboarding' | 'conversation_ended'>, quiz: WakePayload['quiz'], notebook?: NotebookRow) {
      void waker.send(await payload(event, { conversation_id: open?.id ?? null, quiz }, notebook));
    },

    /** /stop: false when there's no conversation to end */
    async stop() {
      if (!open) return false;
      await opts.say(STOPPED_TEXT);
      await end('stop');
      return true;
    },

    /** On startup: reopen the latest conversation if my last message in it is under 60 minutes old and it wasn't stopped */
    async resume() {
      const latest = await store.latestConversation(STOPPED_TEXT);
      if (!latest || latest.stopped) return null;
      const left = idleMs - (now().getTime() - latest.lastActivity.getTime());
      if (left <= 0) return null;
      arm(latest.conversationId, left);
      log.info({ conversationId: latest.conversationId, minutesLeft: Math.round(left / 60_000) }, 'conversation resumed');
      return latest.conversationId;
    },

    /** Resolves once an idle ending that's under way has queued its conversation_ended (for tests) */
    idle: () => ending,

    /** Stops the idle timer without ending the conversation (shutdown: a restart resumes it) */
    pause() {
      open?.timer.cancel();
    },
  };
}

export type Conversations = ReturnType<typeof createConversations>;
