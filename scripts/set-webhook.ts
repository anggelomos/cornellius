/**
 * Points the bot's webhook at <PUBLIC_URL>/telegram with the secret header and the update types Cornellius
 * handles, then shows Telegram's view of it. Prints no token or secret.
 *
 * Usage: node --env-file=.env scripts/set-webhook.ts [--info]
 */
import { loadConfig } from '../src/config.ts';
import { ALLOWED_UPDATES } from '../src/telegram-in.ts';
import { createTelegramApi } from '../src/telegram.ts';

const config = loadConfig();
const api = createTelegramApi(config.telegram.botToken);
const me = await api.getMe();
console.log(`bot: @${me.username}`);
if (!process.argv.includes('--info')) {
  await api.setWebhook(`${config.publicUrl}/telegram`, config.telegram.webhookSecret, ALLOWED_UPDATES);
  console.log('webhook set');
}
const info = await api.getWebhookInfo();
console.log({
  url: info.url,
  allowed_updates: info.allowed_updates,
  pending_update_count: info.pending_update_count,
  last_error: info.last_error_message ? `${new Date(info.last_error_date! * 1000).toISOString()} ${info.last_error_message}` : null,
});
