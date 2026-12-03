import { randomUUID } from 'node:crypto';
import type { Logger } from './log.ts';
import type { Notebooks } from './notebooks.ts';
import type { Parsed } from './parse.ts';
import type { NoteRow, NotebookRow, Store } from './store.ts';
import { HELP_TITLE } from './help.ts';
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

/** A note in a wake payload; its title only when it has one (one I typed, decision 71, or a generated one) */
const brief = (n: NoteRow) => ({ note_id: n.id, type: n.type, text: n.body, ...(n.title ? { title: n.title } : {}) });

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
  store: Pick<Store, 'getNote' | 'latestConversation' | 'firstNoteOf'>;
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
  /**
   * onboarding: the notebook id when this is an onboarding conversation; help: a /help conversation (decision 70);
   * route: the notebook slug whose bot this conversation talks to (decision 75), fixed by its first wake-up so a
   * conversation never moves between bots (null: the default bot; undefined: nothing woken yet)
   */
  let open: { id: string; timer: Timer; onboarding: number | null; help: boolean; route: string | null | undefined } | null = null;
  /** The last idle ending, which runs from a timer */
  let ending: Promise<void> = Promise.resolve();

  /** Starts or restarts the idle timer; the same conversation keeps its kind unless one is given */
  function arm(id: string, ms: number, kind: { onboarding?: number | null; help?: boolean; route?: string | null } = {}) {
    const same = open?.id === id ? open : null;
    open?.timer.cancel();
    open = {
      id,
      timer: schedule(() => void (ending = end('idle')), ms),
      onboarding: kind.onboarding ?? same?.onboarding ?? null,
      help: kind.help ?? same?.help ?? false,
      route: kind.route !== undefined ? kind.route : same?.route,
    };
  }

  /** Wakes the bot of the open conversation, pinning the conversation to this payload's notebook on its first wake-up */
  function sendInConversation(conv: NonNullable<typeof open>, p: WakePayload) {
    if (conv.route === undefined) conv.route = p.notebook?.slug ?? null;
    void waker.send(p, conv.route);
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
    const { id, onboarding, help, route } = open;
    open.timer.cancel();
    open = null;
    log.info({ conversationId: id, reason, help }, 'conversation ended');
    // To the bot that had the conversation; one that never woke anyone goes by the current notebook
    void waker.send(await payload('conversation_ended', { conversation_id: id, reason, ...(help ? { mode: 'help' as const } : {}) }), route);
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
      const conv = open!;
      const onboardingId = conv.onboarding;
      const onboarding = onboardingId !== null ? await onboardingInfo(onboardingId, 'answer') : undefined;
      // An onboarding conversation is about its own notebook, whichever is current now
      const notebook = onboardingId !== null ? ((await notebooks.byId(onboardingId).catch(() => null)) ?? undefined) : undefined;
      const parent = note.replyTo ? await store.getNote(note.replyTo).catch(() => null) : null;
      const extra = {
        conversation_id: note.conversationId,
        message: brief(note),
        replied_to: parent && brief(parent),
        ...(onboarding ? { onboarding } : {}),
        ...(conv.help ? { mode: 'help' as const } : {}),
      };
      sendInConversation(conv, await payload('message', extra, notebook));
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
      arm(id, idleMs, { onboarding: notebookId, help: false });
      log.info({ conversationId: id, notebookId }, 'onboarding conversation opened');
      return id;
    },

    /**
     * /help (decision 70): opens a help conversation, ending the open one first (reason new_conversation). My next
     * messages join it without @ and reach the agent with mode "help"; the caller sends the help text, then helpEvent.
     */
    async openHelp() {
      if (open) await end('new_conversation');
      const id = newId();
      arm(id, idleMs, { onboarding: null, help: true });
      log.info({ conversationId: id }, 'help conversation opened');
      return id;
    },

    /** Wakes the agent with the help event in the open help conversation */
    async helpEvent() {
      const p = await payload('help', { conversation_id: open?.id ?? null, mode: 'help' });
      if (open) sendInConversation(open, p);
      else void waker.send(p);
    },

    /** Whether a conversation is a /help one: the open one, or (after a restart) one whose first message is the help text */
    async isHelp(conversationId: string | null) {
      if (!conversationId) return false;
      if (open?.id === conversationId) return open.help;
      const first = await store.firstNoteOf(conversationId).catch(() => null);
      return !!first && first.type === 'bot_message' && first.body.startsWith(HELP_TITLE);
    },

    /** Wakes the agent with the onboarding event in the open conversation */
    async onboardingEvent(notebook: NotebookRow, phase: 'start' | 'resume', firstQuestion?: string) {
      const info = await onboardingInfo(notebook.id, phase);
      const onboarding = info && (firstQuestion ? { ...info, first_question: firstQuestion } : info);
      const p = await payload('onboarding', { conversation_id: open?.id ?? null, ...(onboarding ? { onboarding } : {}) }, notebook);
      if (open) sendInConversation(open, p);
      else void waker.send(p);
    },

    /**
     * Quiz events (create_*_chapter_quiz, quiz_submitted) go out with the open conversation's id, if any, about the
     * quiz's notebook (which may not be the current one any more), and to that notebook's bot
     */
    async event(event: Exclude<WakeEvent, 'message' | 'onboarding' | 'help' | 'conversation_ended'>, quiz: WakePayload['quiz'], notebook?: NotebookRow) {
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
      const first = await store.firstNoteOf(latest.conversationId).catch(() => null);
      const help = !!first && first.type === 'bot_message' && first.body.startsWith(HELP_TITLE);
      const onboarding = help ? null : ((await opts.onboarding?.notebookFor(latest.conversationId).catch(() => null)) ?? null);
      // Its bot: the onboarding's notebook, else the notebook of its first note (a help conversation's has none: it
      // pins again on its next wake-up)
      const routeId = onboarding ?? first?.notebookId ?? null;
      const routeNb = routeId !== null ? await notebooks.byId(routeId).catch(() => null) : null;
      arm(latest.conversationId, left, { onboarding, help, route: routeNb?.slug });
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
