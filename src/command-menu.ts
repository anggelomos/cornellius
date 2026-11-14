import type { Logger } from './log.ts';
import { commandMenu } from './parse.ts';
import type { TelegramApi } from './telegram.ts';

/**
 * Registers Telegram's command menu (the list shown when typing "/") for my chat on startup, from COMMANDS, the same
 * list the parser and the command handlers use (decision 69). It only calls setMyCommands when the menu differs, and a
 * failure is a warning: the bot works without the menu, so it never holds up startup.
 */
export async function syncCommandMenu(opts: { telegram: Pick<TelegramApi, 'getMyCommands' | 'setMyCommands'>; chatId: number; log: Logger }) {
  const { telegram, chatId, log } = opts;
  const menu = commandMenu();
  try {
    const current = await telegram.getMyCommands(chatId).catch(() => null);
    if (current && JSON.stringify(current) === JSON.stringify(menu)) {
      log.info({ commands: menu.length }, 'command menu already up to date');
      return 'unchanged' as const;
    }
    await telegram.setMyCommands(menu, chatId);
    log.info({ commands: menu.map((c) => c.command) }, 'command menu registered');
    return 'set' as const;
  } catch (err) {
    log.warn({ err: (err as Error).message }, 'command menu not registered');
    return 'failed' as const;
  }
}
