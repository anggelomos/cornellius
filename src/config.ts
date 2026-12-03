import { parseNotebookBots } from './wake-targets.ts';

export type Config = ReturnType<typeof loadConfig>;

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Missing env var ${name}`);
  return value;
}

/** Reads the service's settings from the environment. Later steps add their variables here as they use them. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const userId = Number(required(env, 'TELEGRAM_USER_ID'));
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error('TELEGRAM_USER_ID must be a numeric Telegram user id');
  return {
    // Loopback only: the Cloudflare tunnel runs with host networking and reaches the service there
    host: env.HOST ?? '127.0.0.1',
    port: Number(env.PORT ?? 8788),
    // The tunnel hostname; Telegram's webhook is <publicUrl>/telegram
    publicUrl: (env.PUBLIC_URL ?? 'https://cornellius.lomos.dev').replace(/\/+$/, ''),
    // Mounted at the same absolute path inside the container, so paths mean the same on both sides
    studyDir: env.STUDY_DIR ?? '/home/anggelomos/study',
    // Role cornellius on 127.0.0.1:5433 (host networking); written by scripts/bootstrap-db.sh
    databaseUrl: required(env, 'DATABASE_URL'),
    // Role cornellius_ro, only for the query_sql MCP tool
    queryDatabaseUrl: required(env, 'QUERY_DATABASE_URL'),
    // The Cornellius Grok bot's webhook routine (U3); until it's set, wake-ups fail and I get the error text
    webhookUrl: env.WEBHOOK_URL || undefined,
    webhookKey: env.WEBHOOK_KEY || undefined,
    // Per-notebook sub-bots (decision 75): {"<slug>": {"url", "key"}}; unmapped notebooks use the webhook above
    notebookBots: parseNotebookBots(env.NOTEBOOK_BOTS),
    // Token the cornellius CLI sends to /internal on loopback
    internalToken: required(env, 'INTERNAL_TOKEN'),
    // artifact-hub's agent port (loopback only, no auth)
    artifactHubUrl: env.ARTIFACT_HUB_URL || 'http://127.0.0.1:7173',
    // Bearer token the Grok bot sends to /mcp
    mcpToken: required(env, 'MCP_TOKEN'),
    titles: {
      // Optional until U2: without a key, notes save and titles stay empty
      openRouterApiKey: env.OPENROUTER_API_KEY || undefined,
      model: env.TITLE_MODEL || 'xiaomi/mimo-v2.6-pro',
    },
    telegram: {
      botToken: required(env, 'TELEGRAM_BOT_TOKEN'),
      /** Me: the only user the bot listens to; in a private chat it's also the chat id */
      userId,
      webhookSecret: required(env, 'TELEGRAM_WEBHOOK_SECRET'),
    },
  };
}
