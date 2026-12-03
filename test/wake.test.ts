import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWaker, type WakePayload } from '../src/wake.ts';
import { memLog } from './helpers.ts';

const payload = (n: number, event: WakePayload['event'] = 'message'): WakePayload => ({
  event, conversation_id: 'c1', message: { note_id: n, type: 'note', text: `m${n}` }, replied_to: null, notebook: null, active_chapter: null, sent_at: 'now',
});

/** A fetch whose answers come from a script: a number is a status, an Error a network failure */
function scripted(answers: (number | Error)[]) {
  const seen: { url: string; auth: string; body: WakePayload }[] = [];
  const doFetch = (async (url: string, init: RequestInit) => {
    seen.push({ url, auth: (init.headers as Record<string, string>).Authorization!, body: JSON.parse(init.body as string) });
    const next = answers.shift() ?? 200;
    if (next instanceof Error) throw next;
    return new Response('nope', { status: next });
  }) as unknown as typeof fetch;
  return { seen, doFetch };
}

test('delivers with the bearer key, in order', async () => {
  const { seen, doFetch } = scripted([]);
  const waker = createWaker({ url: 'https://grok.test/hook', key: 'k', log: memLog().log, fetch: doFetch, sleep: async () => {} });
  waker.send(payload(1));
  waker.send(payload(2));
  await waker.idle();
  assert.deepEqual(seen.map((s) => [s.url, s.auth, s.body.message!.note_id]), [['https://grok.test/hook', 'Bearer k', 1], ['https://grok.test/hook', 'Bearer k', 2]]);
});

test('retries 4 times with growing delays, then gives up once; later payloads still wait their turn', async () => {
  const { seen, doFetch } = scripted([500, new Error('ECONNREFUSED'), 502, 503, 504]);
  const waits: number[] = [];
  const gaveUp: number[] = [];
  const { log, lines } = memLog();
  const waker = createWaker({ url: 'u', key: 'k', log, fetch: doFetch, sleep: async (ms) => void waits.push(ms), onGiveUp: async (p) => void gaveUp.push(p.message!.note_id) });
  waker.send(payload(1));
  waker.send(payload(2));
  await waker.idle();
  assert.deepEqual(waits, [2000, 4000, 8000, 16000]);
  assert.deepEqual(seen.map((s) => s.body.message!.note_id), [1, 1, 1, 1, 1, 2]);
  assert.deepEqual(gaveUp, [1]);
  assert.equal(lines.filter((l) => l.msg === 'wake failed').length, 5);
  assert.ok(lines.some((l) => l.level === 'error' && l.msg === 'wake gave up'));
});

test('a retry that succeeds does not give up', async () => {
  const { doFetch } = scripted([500, 200]);
  const gaveUp: number[] = [];
  const waker = createWaker({ url: 'u', key: 'k', log: memLog().log, fetch: doFetch, sleep: async () => {}, onGiveUp: async (p) => void gaveUp.push(p.message!.note_id) });
  await waker.send(payload(1));
  assert.deepEqual(gaveUp, []);
});

test('not configured: every attempt fails and the give-up runs', async () => {
  const gaveUp: string[] = [];
  const { log, lines } = memLog();
  const waker = createWaker({ url: undefined, key: undefined, log, sleep: async () => {}, onGiveUp: async (p) => void gaveUp.push(p.event) });
  await waker.send(payload(1, 'onboarding'));
  assert.deepEqual(gaveUp, ['onboarding']);
  assert.ok(lines.some((l) => l.msg === 'Grok routine not configured (WEBHOOK_URL / WEBHOOK_KEY empty); wake-ups to the default bot will fail'));
});
