import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { createTelegramHandler, parseUpdate, type Update } from '../src/telegram-in.ts';
import { memLog } from './helpers.ts';

const ME = 42;
const SECRET = 'webhook-secret';

const message = (updateId: number, extra: Record<string, unknown> = {}, from = ME) => ({
  update_id: updateId,
  message: { message_id: updateId * 10, date: 1_793_580_000, chat: { id: from, type: 'private' }, from: { id: from }, text: `msg ${updateId}`, ...extra },
});

/** The real app with the Telegram route on a random port; onUpdate records what it gets */
async function serve(onUpdate?: (u: Update) => Promise<void>) {
  const got: Update[] = [];
  const { log, lines } = memLog();
  const tg = createTelegramHandler({ secret: SECRET, myUserId: ME, log, onUpdate: onUpdate ?? (async (u) => void got.push(u)) });
  const server = createApp({ telegram: tg.handler }).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const { port } = server.address() as AddressInfo;
  const post = (body: unknown, secret: string | null = SECRET) =>
    fetch(`http://127.0.0.1:${port}/telegram`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(secret === null ? {} : { 'X-Telegram-Bot-Api-Secret-Token': secret }) },
      body: JSON.stringify(body),
    });
  return { got, lines, post, idle: tg.idle, close: () => server.close() };
}

test('parseUpdate: my text message, with and without a reply', () => {
  assert.deepEqual(parseUpdate(message(1), ME), {
    kind: 'message',
    updateId: 1,
    messageId: 10,
    date: new Date(1_793_580_000_000),
    text: 'msg 1',
    replyToMessageId: null,
  });
  const reply = parseUpdate(message(2, { reply_to_message: { message_id: 5 } }), ME);
  assert.equal((reply as { replyToMessageId: number }).replyToMessageId, 5);
});

test('parseUpdate: edits and button taps', () => {
  const edit = { update_id: 3, edited_message: { message_id: 30, date: 1, edit_date: 2, chat: { id: ME, type: 'private' }, from: { id: ME }, text: 'fixed' } };
  assert.deepEqual(parseUpdate(edit, ME), { kind: 'edited_message', updateId: 3, messageId: 30, editDate: new Date(2000), text: 'fixed' });
  const tap = { update_id: 4, callback_query: { id: 'cb', from: { id: ME }, data: 'q:pre:1:2:yes', message: { message_id: 40, chat: { id: ME } } } };
  assert.deepEqual(parseUpdate(tap, ME), { kind: 'callback_query', updateId: 4, callbackQueryId: 'cb', data: 'q:pre:1:2:yes', messageId: 40 });
});

test('parseUpdate: other users, groups, non-text and other update types are ignored', () => {
  assert.deepEqual(parseUpdate(message(5, {}, 99), ME), { ignored: 'not my private chat' });
  assert.deepEqual(parseUpdate(message(6, { chat: { id: -100, type: 'group' } }), ME), { ignored: 'not my private chat' });
  const photo = message(7);
  delete (photo.message as { text?: string }).text;
  assert.deepEqual(parseUpdate(photo, ME), { ignored: 'not a text message' });
  assert.deepEqual(parseUpdate({ update_id: 8, callback_query: { id: 'x', from: { id: 99 }, data: 'd' } }, ME), { ignored: 'not my callback query' });
  assert.deepEqual(parseUpdate({ update_id: 9, my_chat_member: {} }, ME), { ignored: 'unsupported update type' });
  assert.deepEqual(parseUpdate({}, ME), { ignored: 'not an update' });
});

test('POST /telegram: a wrong or missing secret gets 401 and nothing is handled', async () => {
  const s = await serve();
  try {
    assert.equal((await s.post(message(1), null)).status, 401);
    assert.equal((await s.post(message(2), 'wrong')).status, 401);
    await s.idle();
    assert.equal(s.got.length, 0);
  } finally {
    s.close();
  }
});

test('POST /telegram: my messages are handled once, others are answered 200 and dropped', async () => {
  const s = await serve();
  try {
    assert.equal((await s.post(message(1))).status, 200);
    assert.equal((await s.post(message(1))).status, 200); // Telegram redelivery
    assert.equal((await s.post(message(2, {}, 99))).status, 200);
    await s.idle();
    assert.deepEqual(s.got.map((u) => u.updateId), [1]);
    // The ignored update is logged without its text
    assert.ok(s.lines.some((l) => l.msg === 'telegram update ignored'));
    assert.ok(!JSON.stringify(s.lines).includes('msg 2'));
  } finally {
    s.close();
  }
});

test('POST /telegram answers before handling, and updates are handled one at a time in order', async () => {
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const s = await serve(async (u) => {
    order.push(`start ${u.updateId}`);
    if (u.updateId === 1) await gate;
    order.push(`end ${u.updateId}`);
  });
  try {
    assert.equal((await s.post(message(1))).status, 200); // answered while update 1 is still blocked
    assert.equal((await s.post(message(2))).status, 200);
    assert.deepEqual(order, ['start 1']);
    release();
    await s.idle();
    assert.deepEqual(order, ['start 1', 'end 1', 'start 2', 'end 2']);
  } finally {
    s.close();
  }
});

test('a failing update is logged and does not stop the next one', async () => {
  const handled: number[] = [];
  const s = await serve(async (u) => {
    if (u.updateId === 1) throw new Error('boom');
    handled.push(u.updateId);
  });
  try {
    await s.post(message(1));
    await s.post(message(2));
    await s.idle();
    assert.deepEqual(handled, [2]);
    assert.ok(s.lines.some((l) => l.level === 'error' && l.msg === 'telegram update failed'));
  } finally {
    s.close();
  }
});
