/**
 * Telegram Bot API over plain fetch (decision 4: no Telegram library).
 * The bot token is part of every request URL, so no error from here ever carries the URL or the token.
 */

export type InlineButton = { text: string; callbackData: string };

export type SendOptions = {
  /** Telegram message id to reply to; sent even if that message is gone */
  replyTo?: number;
  /** One row of inline buttons (the quiz offer's Yes and No) */
  buttons?: InlineButton[];
};

export class TelegramError extends Error {
  readonly method: string;
  readonly code: number | undefined;

  constructor(method: string, code: number | undefined, description: string) {
    super(`Telegram ${method} failed${code ? ` (${code})` : ''}: ${description}`);
    this.name = 'TelegramError';
    this.method = method;
    this.code = code;
  }
}

export type Fetch = typeof fetch;

const keyboard = (buttons?: InlineButton[]) =>
  buttons?.length ? { inline_keyboard: [buttons.map((b) => ({ text: b.text, callback_data: b.callbackData }))] } : undefined;

export function createTelegramApi(token: string, { fetch: doFetch = fetch, baseUrl = 'https://api.telegram.org', timeoutMs = 15_000 } = {}) {
  const redact = (text: string) => text.split(token).join('<token>');

  async function call<T>(method: string, params: Record<string, unknown>): Promise<T> {
    let res: Response;
    try {
      res = await doFetch(`${baseUrl}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      // Network errors and timeouts; their messages can include the URL
      throw new TelegramError(method, undefined, redact((err as Error).message));
    }
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; result?: T; description?: string; error_code?: number };
    if (!body.ok) throw new TelegramError(method, body.error_code ?? res.status, redact(body.description ?? res.statusText));
    return body.result as T;
  }

  return {
    /** Sends a text message and returns its Telegram message id */
    async sendMessage(chatId: number, text: string, opts: SendOptions = {}) {
      const msg = await call<{ message_id: number }>('sendMessage', {
        chat_id: chatId,
        text,
        ...(opts.replyTo ? { reply_parameters: { message_id: opts.replyTo, allow_sending_without_reply: true } } : {}),
        ...(opts.buttons?.length ? { reply_markup: keyboard(opts.buttons) } : {}),
      });
      return msg.message_id;
    },

    /** Replaces a message's text; without buttons, any inline keyboard is removed */
    async editMessageText(chatId: number, messageId: number, text: string, buttons?: InlineButton[]) {
      await call('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text,
        reply_markup: keyboard(buttons) ?? { inline_keyboard: [] },
      });
    },

    async setMessageReaction(chatId: number, messageId: number, emoji: string) {
      await call('setMessageReaction', { chat_id: chatId, message_id: messageId, reaction: [{ type: 'emoji', emoji }] });
    },

    /** Stops the button's loading spinner, with an optional short toast */
    async answerCallbackQuery(callbackQueryId: string, text?: string) {
      await call('answerCallbackQuery', { callback_query_id: callbackQueryId, ...(text ? { text } : {}) });
    },

    async setWebhook(url: string, secretToken: string, allowedUpdates: string[]) {
      await call('setWebhook', { url, secret_token: secretToken, allowed_updates: allowedUpdates, drop_pending_updates: false });
    },

    async getWebhookInfo() {
      return call<{ url: string; pending_update_count: number; last_error_date?: number; last_error_message?: string; allowed_updates?: string[] }>(
        'getWebhookInfo',
        {},
      );
    },

    /** The command menu for one chat (the bot only answers my private chat) */
    async setMyCommands(commands: { command: string; description: string }[], chatId: number) {
      await call('setMyCommands', { commands, scope: { type: 'chat', chat_id: chatId } });
    },

    async getMyCommands(chatId: number) {
      return call<{ command: string; description: string }[]>('getMyCommands', { scope: { type: 'chat', chat_id: chatId } });
    },

    async getMe() {
      return call<{ id: number; username: string }>('getMe', {});
    },
  };
}

export type TelegramApi = ReturnType<typeof createTelegramApi>;
