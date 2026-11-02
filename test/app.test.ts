import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';

test('GET /health answers 200 with ok', async () => {
  const server = createApp().listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
  } finally {
    server.close();
  }
});

const ENV = { DATABASE_URL: 'postgresql://x', INTERNAL_TOKEN: 'i', QUERY_DATABASE_URL: 'postgresql://ro', MCP_TOKEN: 't', TELEGRAM_BOT_TOKEN: '1:abc', TELEGRAM_USER_ID: '42', TELEGRAM_WEBHOOK_SECRET: 's' };

test('config defaults to loopback on 8788 and requires the database and Telegram settings', () => {
  for (const key of Object.keys(ENV)) {
    assert.throws(() => loadConfig({ ...ENV, [key]: '' }), new RegExp(key));
  }
  assert.throws(() => loadConfig({ ...ENV, TELEGRAM_USER_ID: '@me' }), /numeric/);
  const config = loadConfig(ENV);
  assert.equal(config.telegram.userId, 42);
  assert.equal(config.publicUrl, 'https://cornellius.lomos.dev');
  assert.equal(config.titles.openRouterApiKey, undefined);
  assert.equal(config.titles.model, 'xiaomi/mimo-v2.6-pro');
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 8788);
  assert.equal(config.studyDir, '/home/anggelomos/study');
});
