import { timingSafeEqual } from 'node:crypto';
import type { RequestHandler } from 'express';
import type { Logger } from './log.ts';

/** The updates Cornellius acts on (decision 4); everything else is ignored and never stored */
export type Update =
  | { kind: 'message'; updateId: number; messageId: number; date: Date; text: string; replyToMessageId: number | null }
  | { kind: 'edited_message'; updateId: number; messageId: number; editDate: Date; text: string }
  | { kind: 'callback_query'; updateId: number; callbackQueryId: string; data: string; messageId: number | null };

/** What setWebhook asks Telegram to send */
export const ALLOWED_UPDATES = ['message', 'edited_message', 'callback_query'];

type Raw = Record<string, any>;

/**
 * Turns a raw Telegram update into one Cornellius handles, or a reason it's ignored.
 * Only my private chat counts: another user, a group, or a non-text message is ignored.
 */
export function parseUpdate(raw: Raw, myUserId: number): Update | { ignored: string } {
  const updateId = raw?.update_id;
  if (typeof updateId !== 'number') return { ignored: 'not an update' };

  const fromMe = (m: Raw | undefined) => m?.from?.id === myUserId && m?.chat?.id === myUserId && m?.chat?.type === 'private';

  if (raw.message || raw.edited_message) {
    const edited = !raw.message;
    const m: Raw = raw.message ?? raw.edited_message;
    if (!fromMe(m)) return { ignored: 'not my private chat' };
    if (typeof m.text !== 'string') return { ignored: 'not a text message' };
    return edited
      ? { kind: 'edited_message', updateId, messageId: m.message_id, editDate: new Date((m.edit_date ?? m.date) * 1000), text: m.text }
      : {
          kind: 'message',
          updateId,
          messageId: m.message_id,
          date: new Date(m.date * 1000),
          text: m.text,
          replyToMessageId: typeof m.reply_to_message?.message_id === 'number' ? m.reply_to_message.message_id : null,
        };
  }

  if (raw.callback_query) {
    const q: Raw = raw.callback_query;
    if (q.from?.id !== myUserId) return { ignored: 'not my callback query' };
    if (q.message && q.message.chat?.id !== myUserId) return { ignored: 'not my private chat' };
    if (typeof q.data !== 'string') return { ignored: 'callback query without data' };
    return { kind: 'callback_query', updateId, callbackQueryId: q.id, data: q.data, messageId: q.message?.message_id ?? null };
  }

  return { ignored: 'unsupported update type' };
}

function secretMatches(given: string | undefined, secret: string) {
  const a = Buffer.from(given ?? '');
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * POST /telegram. Checks the secret header, answers 200 at once (so Telegram doesn't redeliver while we work),
 * then hands updates to onUpdate one at a time, in arrival order (decision 46). Recently seen update ids are
 * dropped; notes are also unique by Telegram message id, which catches redeliveries after a restart.
 */
export function createTelegramHandler(opts: { secret: string; myUserId: number; onUpdate: (u: Update) => Promise<void>; log: Logger; rememberUpdates?: number }) {
  const { secret, myUserId, onUpdate, log, rememberUpdates = 1000 } = opts;
  const seen = new Set<number>();
  let tail: Promise<void> = Promise.resolve();

  const handler: RequestHandler = (req, res) => {
    if (!secretMatches(req.get('X-Telegram-Bot-Api-Secret-Token'), secret)) {
      log.warn({ ip: req.get('Cf-Connecting-Ip') ?? req.ip }, 'telegram webhook: wrong or missing secret');
      res.sendStatus(401);
      return;
    }
    res.sendStatus(200);

    const update = parseUpdate(req.body, myUserId);
    if ('ignored' in update) {
      log.info({ updateId: req.body?.update_id, reason: update.ignored }, 'telegram update ignored');
      return;
    }
    if (seen.has(update.updateId)) {
      log.info({ updateId: update.updateId }, 'telegram update already seen');
      return;
    }
    seen.add(update.updateId);
    if (seen.size > rememberUpdates) seen.delete(seen.values().next().value!);

    tail = tail.then(() => onUpdate(update)).catch((err) => log.error({ updateId: update.updateId, kind: update.kind, err }, 'telegram update failed'));
  };

  /** Resolves once every update received so far is handled (for tests and shutdown) */
  const idle = () => tail;
  return { handler, idle };
}
