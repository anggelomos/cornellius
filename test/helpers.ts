import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { runMigrations, type Database } from '../src/db.ts';
import type { Logger } from '../src/log.ts';
import type { WakePayload } from '../src/wake.ts';

// One in-process Postgres (PGlite) per test file, with the real migrations; starting one takes seconds
let shared: Promise<{ client: PGlite; db: Database }> | undefined;

/** The file's PGlite with every cornellius table emptied (tests in a file run one at a time) */
export async function testDb() {
  shared ??= (async () => {
    const client = new PGlite();
    // As in production, where scripts/bootstrap-db.sh creates the schema and its owner role
    await client.exec('CREATE SCHEMA cornellius');
    const db = drizzle({ client }) as unknown as Database;
    await runMigrations(db);
    return { client, db };
  })();
  const { client, db } = await shared;
  await client.exec('TRUNCATE cornellius.quiz_items, cornellius.quizzes, cornellius.notes, cornellius.notebooks RESTART IDENTITY CASCADE');
  return { client, db };
}

/** A logger that keeps its lines, for assertions */
export function memLog() {
  const lines: { level: string; obj: unknown; msg?: string }[] = [];
  // pino also takes a lone message string
  const at = (level: string) => (obj: unknown, msg?: string) =>
    void lines.push(typeof obj === 'string' ? { level, obj: {}, msg: obj } : { level, obj, msg });
  const log = { info: at('info'), warn: at('warn'), error: at('error'), debug: at('debug') } as unknown as Logger;
  return { log, lines };
}

/** A Telegram API that records calls; sent messages get ids from 1000 up */
export function fakeTelegram(opts: { failSend?: boolean } = {}) {
  const calls: { method: string; args: unknown[] }[] = [];
  let nextId = 1000;
  const record = (method: string) => async (...args: unknown[]) => void calls.push({ method, args });
  return {
    calls,
    api: {
      async sendMessage(...args: unknown[]) {
        calls.push({ method: 'sendMessage', args });
        if (opts.failSend) throw new Error('Telegram sendMessage failed: Bad Gateway');
        return nextId++;
      },
      setMessageReaction: record('setMessageReaction'),
      answerCallbackQuery: record('answerCallbackQuery'),
      editMessageText: record('editMessageText'),
    },
  };
}

/** An empty temporary folder, standing in for ~/study */
export function tmpStudyDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cornellius-study-'));
}

/** A real HTTP receiver standing in for the Grok routine; it can be told to fail */
export async function testReceiver() {
  const got: WakePayload[] = [];
  const auth: string[] = [];
  let status = 200;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      auth.push(req.headers.authorization ?? '');
      if (status === 200) got.push(JSON.parse(body));
      res.writeHead(status).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`, got, auth, fail: (s: number) => (status = s), close: () => server.close() };
}

/** Timers fired by hand */
export function manualClock(start: Date) {
  let t = start.getTime();
  const timers: { fn: () => void; at: number; live: boolean }[] = [];
  return {
    now: () => new Date(t),
    schedule: (fn: () => void, ms: number) => {
      const timer = { fn, at: t + ms, live: true };
      timers.push(timer);
      return { cancel: () => (timer.live = false) };
    },
    /** Moves time forward and fires what's due */
    advance(ms: number) {
      t += ms;
      for (const timer of timers) if (timer.live && timer.at <= t) (timer.live = false), timer.fn();
    },
  };
}
