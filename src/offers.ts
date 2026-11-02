import type { Conversations } from './conversations.ts';
import type { Core } from './core.ts';
import type { Logger } from './log.ts';
import { UserError, type Notebooks } from './notebooks.ts';
import type { Chapter } from './schema.ts';
import type { NotebookRow, Store } from './store.ts';
import type { TelegramApi } from './telegram.ts';
import type { Update } from './telegram-in.ts';

type Kind = 'pre' | 'post';
type CallbackUpdate = Extract<Update, { kind: 'callback_query' }>;

/** Button data: q:<pre|post>:<notebook id>:<chapter>:<yes|no>, well under Telegram's 64 bytes */
export const offerData = (kind: Kind, notebookId: number, chapter: number, answer: 'yes' | 'no') => `q:${kind}:${notebookId}:${chapter}:${answer}`;

export function parseOfferData(data: string) {
  const m = /^q:(pre|post):(\d+):(\d+):(yes|no)$/.exec(data);
  return m ? { kind: m[1] as Kind, notebookId: Number(m[2]), chapter: Number(m[3]), yes: m[4] === 'yes' } : null;
}

export const offerText = (kind: Kind, chapter: Chapter) =>
  kind === 'pre'
    ? `📝 Pre-quiz for chapter ${chapter.n}. ${chapter.name}? A few open questions before you read, to see what you already know.`
    : `📝 Post-quiz for chapter ${chapter.n}. ${chapter.name}? A few open questions on what you just read.`;

const EVENT = { pre: 'create_pre_chapter_quiz', post: 'create_post_chapter_quiz' } as const;

/**
 * Quiz offers (decisions 21, 42, 43): a Telegram message with Yes and No buttons when I open a chapter for the first
 * time (pre-quiz) or finish one (post-quiz). Yes wakes the agent to write the quiz; No does nothing. /quiz asks for
 * one directly. The pre-quiz offer is only sent once per chapter (preOfferedAt).
 */
export function createOffers(deps: {
  notebooks: Pick<Notebooks, 'markPreOffered' | 'requireCurrent' | 'byId'>;
  store: Pick<Store, 'noteByTelegramId' | 'updateNote' | 'quizCount'>;
  core: Pick<Core, 'send' | 'say'>;
  telegram: Pick<TelegramApi, 'answerCallbackQuery' | 'editMessageText'>;
  conversations: Pick<Conversations, 'event'>;
  chatId: number;
  log: Logger;
}) {
  const { notebooks, store, core, telegram, conversations, chatId, log } = deps;
  /** Offer messages already answered in this process; after a restart, the edited message has no buttons left */
  const answered = new Set<number>();

  async function offer(kind: Kind, nb: NotebookRow, chapter: Chapter) {
    try {
      await core.send(offerText(kind, chapter), {
        type: 'bot_message',
        buttons: [
          { text: 'Yes', callbackData: offerData(kind, nb.id, chapter.n, 'yes') },
          { text: 'No', callbackData: offerData(kind, nb.id, chapter.n, 'no') },
        ],
      });
    } catch (err) {
      // Not marked as offered, so opening the chapter again offers it again
      log.error({ err, kind, notebookId: nb.id, chapter: chapter.n }, 'quiz offer not sent');
      return;
    }
    if (kind === 'pre') await notebooks.markPreOffered(nb.id, chapter.n);
    log.info({ kind, notebookId: nb.id, chapter: chapter.n }, 'quiz offered');
  }

  /** Asks the agent for a quiz on that notebook's chapter */
  async function request(kind: Kind, nb: NotebookRow, chapter: number) {
    await conversations.event(EVENT[kind], { chapter, kind }, nb);
    log.info({ kind, notebookId: nb.id, chapter }, 'quiz requested');
  }

  return {
    /** notebooks event: a chapter was opened */
    async chapterOpened(nb: NotebookRow, chapter: Chapter, firstOpen: boolean) {
      if (firstOpen) await offer('pre', nb, chapter);
    },

    /** notebooks event: a chapter was finished (the last one too, decision 36) */
    async chapterDone(nb: NotebookRow, chapter: Chapter) {
      await offer('post', nb, chapter);
    },

    /** A tap on Yes or No */
    async handleCallback(u: CallbackUpdate) {
      const answer = (text?: string) => telegram.answerCallbackQuery(u.callbackQueryId, text).catch((err) => log.warn({ err }, 'answerCallbackQuery failed'));
      const offer = parseOfferData(u.data);
      if (!offer || !u.messageId) return answer('This button no longer does anything.');
      if (answered.has(u.messageId)) return answer('Already answered.');
      answered.add(u.messageId);

      const nb = await notebooks.byId(offer.notebookId);
      if (!nb) return answer('That notebook is gone.');
      await answer(offer.yes ? 'Asking Cornellius for the quiz…' : 'Skipped.');

      // Show the choice and drop the buttons, so the offer can't be answered twice
      const stored = await store.noteByTelegramId(u.messageId).catch(() => null);
      const choice = offer.yes ? '✅ Yes: Cornellius is writing it; the link comes here.' : '➖ No, skipped.';
      const text = `${stored?.body ?? `📝 ${offer.kind === 'pre' ? 'Pre' : 'Post'}-quiz for chapter ${offer.chapter}?`}\n\n${choice}`;
      await telegram.editMessageText(chatId, u.messageId, text).catch((err) => log.warn({ err }, 'offer message not edited'));
      if (stored) await store.updateNote(stored.id, { body: text, editedAt: new Date() }).catch((err) => log.warn({ err }, 'offer note not updated'));

      log.info({ kind: offer.kind, notebookId: nb.id, chapter: offer.chapter, yes: offer.yes }, 'quiz offer answered');
      if (offer.yes) await request(offer.kind, nb, offer.chapter);
    },

    /** /quiz [pre|post]: plain /quiz is pre if the active chapter has no quiz yet, else post (decision 43) */
    async quizCommand(args: string) {
      const arg = args.trim().toLowerCase();
      if (arg && arg !== 'pre' && arg !== 'post') return core.say('Use /quiz, /quiz pre or /quiz post.');
      const nb = await notebooks.requireCurrent();
      const chapter = nb.chapters.find((c) => c.n === nb.activeChapter);
      if (!chapter) throw new UserError('No active chapter. Set one with /chapter <n>.');
      const kind: Kind = arg === 'pre' || arg === 'post' ? arg : (await store.quizCount(nb.id, chapter.n)) === 0 ? 'pre' : 'post';
      await core.say(`📝 Asking Cornellius for a ${kind}-quiz on chapter ${chapter.n}. ${chapter.name}; the link comes here.`);
      await request(kind, nb, chapter.n);
    },
  };
}

export type Offers = ReturnType<typeof createOffers>;
