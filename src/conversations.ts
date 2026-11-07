import { randomUUID } from 'node:crypto';
import type { Logger } from './log.ts';
import type { Notebooks } from './notebooks.ts';
import type { Parsed } from './parse.ts';
import type { NoteRow, NotebookRow, Store } from './store.ts';
import type { OnboardingField, WakeEvent, WakePayload, Waker } from './wake.ts';

export const IDLE_MS = 60 * 60_000;

/** The reply to /stop; also how a restart tells a stopped conversation from one still open */
export const STOPPED_TEXT = '👋 Conversation ended.';

type NoteParsed = Extract<Parsed, { kind: 'note' }>;
type Timer = { cancel: () => void };

const defaultSchedule = (fn: () => void, ms: number): Timer => {
  const t = setTimeout(fn, ms);
  return { cancel: () => clearTimeout(t) };
};

const brief = (n: NoteRow) => ({ note_id: n.id, type: n.type, text: n.body });

export type EndReason = 'stop' | 'idle' | 'new_conversation';

/** What conversations need from onboarding (src/onboarding.ts), which is built after them */
export type OnboardingHooks = {
  /** The payload's onboarding field for that notebook */
  info: (notebookId: number, phase: OnboardingField['phase']) => Promise<OnboardingField | undefined>;
  /** Its onboarding conversation ended; it runs after conversation_ended is queued and the conversation is closed */
  ended: (notebookId: number, reason: EndReason) => Promise<void>;
  /** On restart: the notebook whose onboarding uses this conversation, if any */
  notebookFor: (conversationId: string) => Promise<number | null>;
};

/**
 * Conversation mode (decisions 10, 26, 46, 60). `@` opens a conversation; while it's open every message of mine is
 * saved by its prefix and forwarded with the conversation id. It ends on /stop or after 60 minutes without a
 * message from me, and the agent then gets conversation_ended. There's no conversations table: the id lives on
 * each note, and the open conversation is held in memory and recovered from the notes after a restart.
 */
export function createConversations(opts: {
  store: Pick<Store, 'getNote' | 'latestConversation'>;
  notebooks: Pick<Notebooks, 'current' | 'folder' | 'byId'>;
  waker: Pick<Waker, 'send'>;
  say: (text: string) => Promise<void>;
  log: Logger;
  idleMs?: number;
  now?: () => Date;
  schedule?: (fn: () => void, ms: number) => Timer;
  newId?: () => string;
  onboarding?: OnboardingHooks;
}) {
  const { store, notebooks, waker, log, idleMs = IDLE_MS, now = () => new Date(), schedule = defaultSchedule, newId = randomUUID } = opts;
  /** onboarding: the notebook id when this is an onboarding conversation */
  let open: { id: string; timer: Timer; onboarding: number | null } | null = null;
  /** The last idle ending, which runs from a timer */
  let ending: Promise<void> = Promise.resolve();

  function arm(id: string, ms: number, onboarding = open?.id === id ? open.onboarding : null) {
    open?.timer.cancel();
    open = { id, timer: schedule(() => void (ending = end('idle')), ms), onboarding };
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

  async function end(reason: EndReason) {
    if (!open) return;
    const { id, onboarding } = open;
    open.timer.cancel();
    open = null;
    log.info({ conversationId: id, reason }, 'conversation ended');
    void waker.send(await payload('conversation_ended', { conversation_id: id, reason }));
    if (onboarding !== null) await opts.onboarding?.ended(onboarding, reason).catch((err) => log.error({ err, notebookId: onboarding }, 'onboarding not paused'));
  }

  const onboardingInfo = (notebookId: number, phase: OnboardingField['phase']) =>
    opts.onboarding?.info(notebookId, phase).catch((err) => (log.error({ err, notebookId }, 'onboarding state not read'), undefined));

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
      const onboardingId = open!.onboarding;
      const onboarding = onboardingId !== null ? await onboardingInfo(onboardingId, 'answer') : undefined;
      // An onboarding conversation is about its own notebook, whichever is current now
      const notebook = onboardingId !== null ? ((await notebooks.byId(onboardingId).catch(() => null)) ?? undefined) : undefined;
      const parent = note.replyTo ? await store.getNote(note.replyTo).catch(() => null) : null;
      const extra = { conversation_id: note.conversationId, message: brief(note), replied_to: parent && brief(parent), ...(onboarding ? { onboarding } : {}) };
      void waker.send(await payload('message', extra, notebook));
    },

    /** The open conversation's onboarding notebook, if it's an onboarding conversation */
    onboardingNotebook: () => open?.onboarding ?? null,

    /** The notebook of a note in this conversation, when it's the open onboarding one (decision 67); else null */
    async notebookOf(conversationId: string | null) {
      if (!conversationId || open?.id !== conversationId || open.onboarding === null) return null;
      return notebooks.byId(open.onboarding);
    },

    /**
     * Opens a new conversation for a notebook's onboarding (decision 60), ending the open one first (reason
     * new_conversation). My replies join it without @; the caller sends the opening messages and then onboardingEvent.
     */
    async openOnboarding(notebookId: number) {
      if (open) await end('new_conversation');
      const id = newId();
      arm(id, idleMs, notebookId);
      log.info({ conversationId: id, notebookId }, 'onboarding conversation opened');
      return id;
    },

    /** Wakes the agent with the onboarding event in the open conversation */
    async onboardingEvent(notebook: NotebookRow, phase: 'start' | 'resume', firstQuestion?: string) {
      const info = await onboardingInfo(notebook.id, phase);
      const onboarding = info && (firstQuestion ? { ...info, first_question: firstQuestion } : info);
      void waker.send(await payload('onboarding', { conversation_id: open?.id ?? null, ...(onboarding ? { onboarding } : {}) }, notebook));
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
      arm(latest.conversationId, left, await opts.onboarding?.notebookFor(latest.conversationId).catch(() => null) ?? null);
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
