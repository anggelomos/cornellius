import { loadConfig } from './config.ts';
import { createApp } from './app.ts';
import { createCommands } from './commands.ts';
import { createConversations } from './conversations.ts';
import { createCore } from './core.ts';
import { connectDb } from './db.ts';
import { mcpRouter } from './mcp.ts';
import { createNotebooks } from './notebooks.ts';
import { createQueryRunner } from './query-sql.ts';
import { createStore } from './store.ts';
import { createTelegramApi } from './telegram.ts';
import { createTelegramHandler } from './telegram-in.ts';
import { createOpenRouterModel, createTitler } from './titles.ts';
import { createWaker, WAKE_FAILED_TEXT } from './wake.ts';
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

const notebooks = createNotebooks({ db: database.db, studyDir: config.studyDir, log });

// The pieces below reply through the core, which is built last and routes to them
const say = (text: string, replyTo?: number | null) => core.say(text, replyTo);
const waker = createWaker({
  url: config.webhookUrl,
  key: config.webhookKey,
  log,
  // conversation_ended is handled silently by the agent, so its failure is only logged
  onGiveUp: async (payload) => {
    if (payload.event !== 'conversation_ended') await say(WAKE_FAILED_TEXT);
  },
});
const conversations = createConversations({ store, notebooks, waker, say, log });
const commands = createCommands({
  notebooks,
  store,
  say,
  log,
  onboarding: () => conversations.startOnboarding(),
  stop: () => conversations.stop(),
});
const core = createCore({
  store,
  telegram: createTelegramApi(config.telegram.botToken),
  chatId: config.telegram.userId,
  log,
  conversationIdFor: (parsed) => conversations.idFor(parsed),
  currentConversationId: () => conversations.current(),
  afterSave: async (note) => {
    titler.queue(note);
    await conversations.noteSaved(note);
  },
  afterEdit: (note) => titler.queue(note),
  onCommand: commands.handle,
});
await conversations.resume().catch((err) => log.error({ err }, 'could not resume the conversation'));
await titler.resume().catch((err) => log.error({ err }, 'could not resume titles'));

const telegram = createTelegramHandler({
  secret: config.telegram.webhookSecret,
  myUserId: config.telegram.userId,
  log,
  onUpdate: core.handleUpdate,
});

const query = createQueryRunner({ url: config.queryDatabaseUrl, log });
const mcp = mcpRouter(config.mcpToken, { core, store, notebooks, query, log, conversationId: () => conversations.current() });

const server = createApp({ telegram: telegram.handler, mcp }).listen(config.port, config.host, () => {
  log.info({ host: config.host, port: config.port }, 'cornellius listening');
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    log.info({ signal }, 'shutting down');
    // The open conversation isn't ended: the next start resumes it
    conversations.pause();
    server.close(() =>
      void telegram
        .idle()
        .then(() => Promise.race([waker.idle(), new Promise((r) => setTimeout(r, 5_000))]))
        .finally(() => Promise.allSettled([database.close(), query.close()]).finally(() => process.exit(0))),
    );
  });
}
