import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTelegramApi, TelegramError, type Fetch } from '../src/telegram.ts';

const TOKEN = '123456:SECRET-token';

/** A fetch that records requests and answers with the given Bot API body */
function fakeFetch(body: unknown, status = 200) {
  const calls: { url: string; params: Record<string, unknown> }[] = [];
  const doFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, params: JSON.parse(init.body as string) });
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }) as unknown as Fetch;
  return { calls, doFetch };
}

test('sendMessage posts to the method URL and returns the message id', async () => {
  const { calls, doFetch } = fakeFetch({ ok: true, result: { message_id: 77 } });
  const api = createTelegramApi(TOKEN, { fetch: doFetch, baseUrl: 'https://tg.test' });
  assert.equal(await api.sendMessage(42, 'hi'), 77);
  assert.equal(calls[0]!.url, `https://tg.test/bot${TOKEN}/sendMessage`);
  assert.deepEqual(calls[0]!.params, { chat_id: 42, text: 'hi' });
});

test('sendMessage with a reply and buttons', async () => {
  const { calls, doFetch } = fakeFetch({ ok: true, result: { message_id: 78 } });
  const api = createTelegramApi(TOKEN, { fetch: doFetch });
  await api.sendMessage(42, 'Quiz?', { replyTo: 10, buttons: [{ text: 'Yes', callbackData: 'y' }, { text: 'No', callbackData: 'n' }] });
  assert.deepEqual(calls[0]!.params, {
    chat_id: 42,
    text: 'Quiz?',
    reply_parameters: { message_id: 10, allow_sending_without_reply: true },
    reply_markup: { inline_keyboard: [[{ text: 'Yes', callback_data: 'y' }, { text: 'No', callback_data: 'n' }]] },
  });
});

test('reaction, callback answer, edit and setWebhook send the right parameters', async () => {
  const { calls, doFetch } = fakeFetch({ ok: true, result: true });
  const api = createTelegramApi(TOKEN, { fetch: doFetch });
  await api.setMessageReaction(42, 10, '👍');
  await api.answerCallbackQuery('cb1');
  await api.editMessageText(42, 11, 'Pre-quiz: yes');
  await api.setWebhook('https://x.test/telegram', 'sec', ['message']);
  assert.deepEqual(
    calls.map((c) => [c.url.split('/').pop(), c.params]),
    [
      ['setMessageReaction', { chat_id: 42, message_id: 10, reaction: [{ type: 'emoji', emoji: '👍' }] }],
      ['answerCallbackQuery', { callback_query_id: 'cb1' }],
      ['editMessageText', { chat_id: 42, message_id: 11, text: 'Pre-quiz: yes', reply_markup: { inline_keyboard: [] } }],
      ['setWebhook', { url: 'https://x.test/telegram', secret_token: 'sec', allowed_updates: ['message'], drop_pending_updates: false }],
    ],
  );
});

test('API errors become TelegramError without the token', async () => {
  const { doFetch } = fakeFetch({ ok: false, error_code: 400, description: 'Bad Request: message to react not found' }, 400);
  const api = createTelegramApi(TOKEN, { fetch: doFetch });
  const err = await api.setMessageReaction(42, 1, '👍').catch((e) => e);
  assert.ok(err instanceof TelegramError);
  assert.equal(err.code, 400);
  assert.equal(err.message, 'Telegram setMessageReaction failed (400): Bad Request: message to react not found');
});

test('network errors that mention the URL are redacted', async () => {
  const doFetch = (async (url: string) => {
    throw new TypeError(`fetch failed for ${url}`);
  }) as unknown as Fetch;
  const api = createTelegramApi(TOKEN, { fetch: doFetch, baseUrl: 'https://tg.test' });
  const err: Error = await api.sendMessage(42, 'x').catch((e) => e);
  assert.doesNotMatch(err.message, /SECRET/);
  assert.match(err.message, /bot<token>\/sendMessage/);
});
