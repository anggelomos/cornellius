import { loadConfig } from './config.ts';
import { createApp } from './app.ts';
import { createCore } from './core.ts';
import { connectDb } from './db.ts';
import { createStore } from './store.ts';
import { createTelegramApi } from './telegram.ts';
import { createTelegramHandler } from './telegram-in.ts';
import { createOpenRouterModel, createTitler } from './titles.ts';
import { logger as log } from './log.ts';

const config = loadConfig();
const database = await connectDb(config.databaseUrl);
log.info('connected to Postgres, migrations applied');

const store = createStore(database.db);
const titler = createTitler({
  model: config.titles.openRouterApiKey ? createOpenRouterModel({ apiKey: config.titles.openRouterApiKey, model: config.titles.model }) : null,
  store,
  log,
});

const core = createCore({
  store,
  telegram: createTelegramApi(config.telegram.botToken),
  chatId: config.telegram.userId,
  log,
  afterSave: (note) => titler.queue(note),
  afterEdit: (note) => titler.queue(note),
});
await titler.resume().catch((err) => log.error({ err }, 'could not resume titles'));

const telegram = createTelegramHandler({
  secret: config.telegram.webhookSecret,
  myUserId: config.telegram.userId,
  log,
  onUpdate: core.handleUpdate,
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
