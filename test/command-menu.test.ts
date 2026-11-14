import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncCommandMenu } from '../src/command-menu.ts';
import { COMMAND_DESCRIPTIONS, COMMANDS, commandMenu, parseMessage } from '../src/parse.ts';
import { createTelegramApi, type Fetch } from '../src/telegram.ts';
import { memLog } from './helpers.ts';

test('the menu lists every handled command once, in order, with a Spanish description within Telegram limits', () => {
  const menu = commandMenu();
  assert.deepEqual(menu.map((c) => c.command), [...COMMANDS]);
  assert.deepEqual(Object.keys(COMMAND_DESCRIPTIONS).sort(), [...COMMANDS].sort());
  for (const { command, description } of menu) {
    assert.match(command, /^[a-z0-9_]{1,32}$/);
    assert.ok(description.length >= 3 && description.length <= 256, command);
    // Each one is a real command for the parser (and so reaches the handlers)
    assert.deepEqual(parseMessage(`/${command}`), { kind: 'command', command, args: '' });
  }
  assert.equal(parseMessage('/start').kind, 'unknown_command');
});

function fakeTelegram(current: unknown, opts: { failGet?: boolean; failSet?: boolean } = {}) {
  const calls: string[] = [];
  const sets: unknown[] = [];
  return {
    calls,
    sets,
    api: {
      async getMyCommands(chatId: number) {
        calls.push(`get ${chatId}`);
        if (opts.failGet) throw new Error('Telegram getMyCommands failed: Bad Gateway');
        return current as { command: string; description: string }[];
      },
      async setMyCommands(commands: { command: string; description: string }[], chatId: number) {
        calls.push(`set ${chatId}`);
        if (opts.failSet) throw new Error('Telegram setMyCommands failed (401): Unauthorized');
        sets.push(commands);
      },
    },
  };
}

test('startup sets the menu when it differs, and leaves it alone when it already matches', async () => {
  const stale = fakeTelegram([{ command: 'stop', description: 'old' }]);
  assert.equal(await syncCommandMenu({ telegram: stale.api, chatId: 42, log: memLog().log }), 'set');
  assert.deepEqual(stale.calls, ['get 42', 'set 42']);
  assert.deepEqual(stale.sets, [commandMenu()]);

  const same = fakeTelegram(commandMenu());
  assert.equal(await syncCommandMenu({ telegram: same.api, chatId: 42, log: memLog().log }), 'unchanged');
  assert.deepEqual(same.calls, ['get 42']);
});

test('a failed read still sets the menu; a failed set is a warning, never an error', async () => {
  const noRead = fakeTelegram(null, { failGet: true });
  assert.equal(await syncCommandMenu({ telegram: noRead.api, chatId: 42, log: memLog().log }), 'set');

  const { log, lines } = memLog();
  const down = fakeTelegram([], { failSet: true });
  assert.equal(await syncCommandMenu({ telegram: down.api, chatId: 42, log }), 'failed');
  assert.ok(lines.some((l) => l.level === 'warn' && l.msg === 'command menu not registered'));
});

test('setMyCommands and getMyCommands are scoped to my private chat', async () => {
  const calls: { url: string; params: Record<string, unknown> }[] = [];
  const doFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, params: JSON.parse(init.body as string) });
    return new Response(JSON.stringify({ ok: true, result: url.endsWith('getMyCommands') ? [] : true }), { status: 200 });
  }) as unknown as Fetch;
  const api = createTelegramApi('1:T', { fetch: doFetch, baseUrl: 'https://tg.test' });
  await api.setMyCommands([{ command: 'stop', description: 'Terminar' }], 42);
  assert.deepEqual(await api.getMyCommands(42), []);
  assert.deepEqual(calls.map((c) => [c.url.split('/').at(-1), c.params]), [
    ['setMyCommands', { commands: [{ command: 'stop', description: 'Terminar' }], scope: { type: 'chat', chat_id: 42 } }],
    ['getMyCommands', { scope: { type: 'chat', chat_id: 42 } }],
  ]);
});
