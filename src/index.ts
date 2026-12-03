import { loadConfig } from './config.ts';
import { createApp } from './app.ts';
import { syncCommandMenu } from './command-menu.ts';
import { helpText } from './help.ts';
import { createCommands } from './commands.ts';
import { createConversations } from './conversations.ts';
import { createCore } from './core.ts';
import { connectDb } from './db.ts';
import { createHubClient } from './hub.ts';
import { internalRouter } from './internal.ts';
import { mcpRouter } from './mcp.ts';
import { createNotebooks } from './notebooks.ts';
import { createOffers } from './offers.ts';
import { createOnboarding } from './onboarding.ts';
import { createQueryRunner } from './query-sql.ts';
import { TEMPLATE_DIR } from './quiz-page.ts';
import { createQuizWaiter } from './quiz-waiter.ts';
import { createQuizService } from './quizzes.ts';
import { quizzes as quizzesTable } from './schema.ts';
import { createStore } from './store.ts';
import { createTelegramApi } from './telegram.ts';
import { createTelegramHandler } from './telegram-in.ts';
import { eq } from 'drizzle-orm';
import { createOpenRouterModel, createTitler } from './titles.ts';
import { createWaker, WAKE_FAILED_TEXT } from './wake.ts';
import { createWakeTargets } from './wake-targets.ts';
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

const notebooks = createNotebooks({
  db: database.db,
  studyDir: config.studyDir,
  log,
  // Opening a chapter for the first time offers a pre-quiz, finishing one a post-quiz
  events: {
    chapterOpened: (nb, chapter, firstOpen) => offers.chapterOpened(nb, chapter, firstOpen),
    chapterDone: (nb, chapter) => offers.chapterDone(nb, chapter),
  },
});

// The pieces below reply through the core, which is built last and routes to them
const say = (text: string, replyTo?: number | null) => core.say(text, replyTo);
const wakeTargets = createWakeTargets({ url: config.webhookUrl, key: config.webhookKey, bots: config.notebookBots });
const mappedSlugs = wakeTargets.slugs();
log.info({ notebookBots: mappedSlugs }, mappedSlugs.length ? `notebook bots mapped: ${mappedSlugs.join(', ')}; other notebooks use the default bot` : 'notebook bots: none mapped; every wake-up goes to the default bot');
const waker = createWaker({
  targets: wakeTargets,
  log,
  // conversation_ended is handled silently by the agent, so its failure is only logged
  onGiveUp: async (payload) => {
    if (payload.event !== 'conversation_ended') await say(WAKE_FAILED_TEXT);
  },
});
const conversations = createConversations({
  store,
  notebooks,
  waker,
  say,
  log,
  onboarding: {
    info: (id, phase) => onboarding.hooks.info(id, phase),
    ended: (id, reason) => onboarding.hooks.ended(id, reason),
    notebookFor: (cid) => onboarding.hooks.notebookFor(cid),
  },
});
const commands = createCommands({
  notebooks,
  store,
  say,
  log,
  notebookCreated: (nb) => onboarding.materialRequest(nb),
  onboarding: () => onboarding.command(),
  stop: () => conversations.stop(),
  // /help: a help conversation, so the help text carries its id (that's how a restart recognises it), then the agent
  help: async () => {
    await conversations.openHelp();
    await say(helpText());
    await conversations.helpEvent();
  },
  quiz: (args) => offers.quizCommand(args),
});
const telegramApi = createTelegramApi(config.telegram.botToken);
// The "/" menu in Telegram, from the same list as the handlers; never awaited, so it can't hold up startup
void syncCommandMenu({ telegram: telegramApi, chatId: config.telegram.userId, log });
const core = createCore({
  store,
  telegram: telegramApi,
  chatId: config.telegram.userId,
  log,
  conversationIdFor: (parsed) => conversations.idFor(parsed),
  currentConversationId: () => conversations.current(),
  conversationNotebook: (id) => conversations.notebookOf(id),
  isHelpConversation: (id) => conversations.isHelp(id),
  afterSave: async (note) => {
    titler.queue(note);
    await conversations.noteSaved(note);
  },
  afterEdit: (note) => titler.queue(note),
  onCommand: commands.handle,
  // m: is the material request, q: the quiz offers
  onCallback: (u) => (u.data.startsWith('m:') ? onboarding.handleCallback(u) : offers.handleCallback(u)),
});
const offers = createOffers({ notebooks, store, core, telegram: telegramApi, conversations, chatId: config.telegram.userId, log });
const onboarding = createOnboarding({ notebooks, conversations, core, telegram: telegramApi, chatId: config.telegram.userId, log });
// A mapped slug with no notebook is probably a typo: its bot would never be woken
for (const slug of mappedSlugs) {
  if (!(await notebooks.bySlug(slug).catch(() => null))) log.warn({ slug }, 'NOTEBOOK_BOTS maps a notebook that does not exist');
}
const resumed = await conversations.resume().catch((err) => (log.error({ err }, 'could not resume the conversation'), null));
await onboarding.reconcile(resumed).catch((err) => log.error({ err }, 'could not reconcile onboarding'));
await titler.resume().catch((err) => log.error({ err }, 'could not resume titles'));

const telegram = createTelegramHandler({
  secret: config.telegram.webhookSecret,
  myUserId: config.telegram.userId,
  log,
  onUpdate: core.handleUpdate,
});

// Quizzes: the service writes them (CLI → /internal), waits for my answers on artifact-hub and wakes the agent
const hub = createHubClient(config.artifactHubUrl);
const waiter = createQuizWaiter({
  db: database.db,
  hub,
  log,
  onSubmitted: async (quizId) => {
    const [quiz] = await database.db.select().from(quizzesTable).where(eq(quizzesTable.id, quizId));
    const nb = quiz ? await notebooks.byId(quiz.notebookId) : null;
    await conversations.event('quiz_submitted', { id: quizId, chapter: quiz!.chapter, kind: quiz!.kind }, nb ?? undefined);
  },
});
const quizService = createQuizService({
  db: database.db,
  notebooks,
  hub,
  sendLink: (text) => say(text),
  watch: (q) => waiter.watch(q),
  templateDir: TEMPLATE_DIR,
  log,
});
for (const q of await quizService.openQuizzes().catch((err) => (log.error({ err }, 'could not list open quizzes'), []))) waiter.watch(q);

const query = createQueryRunner({ url: config.queryDatabaseUrl, log });
const mcp = mcpRouter(config.mcpToken, { core, store, notebooks, onboarding, query, log, conversationId: () => conversations.current() });

const internal = internalRouter(config.internalToken, { quizzes: quizService, log });

const server = createApp({ telegram: telegram.handler, mcp, internal }).listen(config.port, config.host, () => {
  log.info({ host: config.host, port: config.port }, 'cornellius listening');
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    log.info({ signal }, 'shutting down');
    // The open conversation isn't ended: the next start resumes it
    conversations.pause();
    waiter.stop();
    server.close(() =>
      void telegram
        .idle()
        .then(() => Promise.race([waker.idle(), new Promise((r) => setTimeout(r, 5_000))]))
        .finally(() => Promise.allSettled([database.close(), query.close()]).finally(() => process.exit(0))),
    );
  });
}
