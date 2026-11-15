import type { Logger } from './log.ts';
import { unknownCommandText } from './help.ts';
import { parseMessage, type Command, type Parsed } from './parse.ts';
import type { NotebookRow, NoteRow, Store } from './store.ts';
import type { InlineButton, TelegramApi } from './telegram.ts';
import type { Update } from './telegram-in.ts';

export const SAVED_REACTION = '👍';
export const SAVE_FAILED_TEXT = "⚠️ I couldn't save that. Please send it again in a moment.";
/** The reply to an unknown command (e.g. /start): the commands, from the registry, and /help */
export const HELP_TEXT = unknownCommandText();

export type OutgoingType = 'agent_reply' | 'bot_message';

export type SendOptions = {
  type: OutgoingType;
  /** The note this message answers: a Telegram reply to it, and notes.reply_to */
  replyToNoteId?: number | null;
  buttons?: InlineButton[];
  conversationId?: string | null;
};

type NoteParsed = Extract<Parsed, { kind: 'note' }>;

export type CoreDeps = {
  store: Store;
  telegram: Pick<TelegramApi, 'sendMessage' | 'setMessageReaction' | 'answerCallbackQuery' | 'editMessageText'>;
  /** My Telegram user id, which is also the chat id of our private chat */
  chatId: number;
  log: Logger;
  /** Runs after a new note of mine is saved and reacted to (titles, wake-ups) */
  afterSave?: (note: NoteRow, parsed: NoteParsed) => void | Promise<void>;
  /** Runs after an edit changed a note (titles) */
  afterEdit?: (note: NoteRow) => void | Promise<void>;
  /** Handles a button tap (the quiz offers); without it, taps are only answered */
  onCallback?: (update: Extract<Update, { kind: 'callback_query' }>) => Promise<void>;
  /** The conversation id a new note gets (the open one, or a new one when it wakes the agent) */
  conversationIdFor?: (parsed: NoteParsed) => string | null;
  /** The open conversation's id, which outgoing messages carry */
  currentConversationId?: () => string | null;
  /**
   * The notebook a note in this conversation belongs to when it isn't the current one: an onboarding conversation
   * keeps its notebook even if I switch or create another meanwhile (decision 67). Null: the current notebook
   */
  conversationNotebook?: (conversationId: string | null) => Promise<NotebookRow | null>;
  /** Whether a conversation is a /help conversation, whose messages aren't study notes (decision 70) */
  isHelpConversation?: (conversationId: string | null) => Promise<boolean>;
  /** Handles a command; until the commands step it only answers that it isn't there yet */
  onCommand?: (command: Command, args: string, update: Extract<Update, { kind: 'message' }>) => Promise<void>;
};

/**
 * The note service (decisions 4, 7, 29, 45, 46): stores each of my messages by its prefix and reacts 👍, links
 * replies, applies edits, and stores every outgoing message after it's sent.
 */
export function createCore(deps: CoreDeps) {
  const { store, telegram, chatId, log } = deps;

  /** Sends a message, then stores it with its Telegram id. A failed send throws; a failed store is only logged */
  async function send(text: string, opts: SendOptions): Promise<{ messageId: number; note: NoteRow | null }> {
    const replyTo = opts.replyToNoteId ? await store.getNote(opts.replyToNoteId).catch(() => null) : null;
    const messageId = await telegram.sendMessage(chatId, text, { replyTo: replyTo?.telegramMessageId ?? undefined, buttons: opts.buttons });
    try {
      const note = await store.insertNote({
        type: opts.type,
        body: text,
        telegramMessageId: messageId,
        replyTo: opts.replyToNoteId ?? null,
        conversationId: opts.conversationId !== undefined ? opts.conversationId : (deps.currentConversationId?.() ?? null),
      });
      return { messageId, note };
    } catch (err) {
      log.error({ err, messageId, type: opts.type }, 'sent message not stored');
      return { messageId, note: null };
    }
  }

  /** A bot_message that never throws: used for errors and command replies */
  async function say(text: string, replyToNoteId?: number | null) {
    try {
      await send(text, { type: 'bot_message', replyToNoteId });
    } catch (err) {
      log.error({ err }, 'could not send a message');
    }
  }

  /** Reacts to a stored note's Telegram message */
  async function react(noteId: number, emoji: string) {
    const note = await store.getNote(noteId);
    if (!note?.telegramMessageId) throw new Error(`Note ${noteId} has no Telegram message to react to.`);
    await telegram.setMessageReaction(chatId, note.telegramMessageId, emoji);
  }

  async function handleMessage(u: Extract<Update, { kind: 'message' }>) {
    const parsed = parseMessage(u.text);
    if (parsed.kind === 'unknown_command') return say(HELP_TEXT);
    if (parsed.kind === 'command') {
      if (deps.onCommand) return deps.onCommand(parsed.command, parsed.args, u);
      return say(`/${parsed.command} isn't available yet.`);
    }

    let note: NoteRow | null;
    try {
      const conversationId = deps.conversationIdFor?.(parsed) ?? null;
      const replyTo = u.replyToMessageId ? await store.noteByTelegramId(u.replyToMessageId) : null;
      // In help mode a message is a question about the app: kept as a plain note, word for word, outside any notebook
      const help = conversationId !== null && (await deps.isHelpConversation?.(conversationId));
      const notebook = help ? null : ((await deps.conversationNotebook?.(conversationId)) ?? (await store.currentNotebook()));
      note = await store.insertNote(help ? {
        type: 'note',
        body: u.text.trim(),
        telegramMessageId: u.messageId,
        replyTo: replyTo?.id ?? null,
        conversationId,
        createdAt: u.date,
      } : {
        type: parsed.type,
        body: parsed.body,
        // A title I typed (`title -: body`, decision 71); otherwise the title step writes one
        ...(parsed.title ? { title: parsed.title } : {}),
        notebookId: notebook?.id ?? null,
        chapter: notebook?.activeChapter ?? null,
        telegramMessageId: u.messageId,
        replyTo: replyTo?.id ?? null,
        status: parsed.type === 'question' ? 'open' : null,
        conversationId,
        createdAt: u.date,
      });
    } catch (err) {
      log.error({ err, messageId: u.messageId }, 'note not saved');
      return say(SAVE_FAILED_TEXT);
    }
    if (!note) {
      log.info({ messageId: u.messageId }, 'note already stored; redelivery skipped');
      return;
    }
    log.info({ noteId: note.id, type: note.type, wake: parsed.wake }, 'note saved');

    try {
      await telegram.setMessageReaction(chatId, u.messageId, SAVED_REACTION);
    } catch (err) {
      log.warn({ err, noteId: note.id }, 'reaction failed');
    }
    await deps.afterSave?.(note, parsed);
  }

  async function handleEdit(u: Extract<Update, { kind: 'edited_message' }>) {
    const parsed = parseMessage(u.text);
    const existing = await store.noteByTelegramId(u.messageId);
    // Edits of commands, of messages that were never stored, or into a command leave everything as it was
    if (!existing || parsed.kind !== 'note' || existing.type === 'agent_reply' || existing.type === 'bot_message') {
      log.info({ messageId: u.messageId }, 'edit ignored');
      return;
    }
    // A help-mode message stays a plain note: only its text changes
    if (await deps.isHelpConversation?.(existing.conversationId)) {
      await store.updateNote(existing.id, { body: u.text.trim(), editedAt: u.editDate });
      log.info({ noteId: existing.id }, 'help note edited');
      return;
    }
    const status = parsed.type !== 'question' ? null : existing.type === 'question' ? existing.status : 'open';
    const title = parsed.title ?? null;
    const changed = parsed.type !== existing.type || parsed.body !== existing.body || (title !== null && title !== existing.title);
    const note = await store.updateNote(existing.id, {
      type: parsed.type,
      body: parsed.body,
      status,
      // A typed title replaces the old one; otherwise a new text needs a new title, which the title step re-queues
      ...(changed ? { title } : {}),
      editedAt: u.editDate,
    });
    log.info({ noteId: existing.id, type: parsed.type }, 'note edited');
    if (note && changed) await deps.afterEdit?.(note);
  }

  async function handleCallback(u: Extract<Update, { kind: 'callback_query' }>) {
    if (deps.onCallback) return deps.onCallback(u);
    await telegram.answerCallbackQuery(u.callbackQueryId).catch((err) => log.warn({ err }, 'answerCallbackQuery failed'));
  }

  async function handleUpdate(u: Update) {
    if (u.kind === 'message') return handleMessage(u);
    if (u.kind === 'edited_message') return handleEdit(u);
    return handleCallback(u);
  }

  return { handleUpdate, send, say, react };
}

export type Core = ReturnType<typeof createCore>;
