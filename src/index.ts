import { loadConfig } from './config.ts';
import { createApp } from './app.ts';
import { connectDb } from './db.ts';
import { createTelegramHandler } from './telegram-in.ts';
import { logger as log } from './log.ts';

const config = loadConfig();
const database = await connectDb(config.databaseUrl);
log.info('connected to Postgres, migrations applied');

// Step 5: updates are only logged (never their text); saving and replying come in steps 6 and 7
const telegram = createTelegramHandler({
  secret: config.telegram.webhookSecret,
  myUserId: config.telegram.userId,
  log,
  onUpdate: async (u) => {
    if (u.kind === 'callback_query') log.info({ updateId: u.updateId, kind: u.kind, messageId: u.messageId }, 'telegram update received');
    else log.info({ updateId: u.updateId, kind: u.kind, messageId: u.messageId, chars: u.text.length }, 'telegram update received');
  },
});

const server = createApp({ telegram: telegram.handler }).listen(config.port, config.host, () => {
  log.info({ host: config.host, port: config.port }, 'cornellius listening');
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    log.info({ signal }, 'shutting down');
    server.close(() => void telegram.idle().finally(() => database.close().finally(() => process.exit(0))));
  });
}
