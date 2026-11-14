import type { Logger } from './log.ts';
import { UserError, type Notebooks } from './notebooks.ts';
import { helpText } from './help.ts';
import type { Command } from './parse.ts';
import type { Chapter } from './schema.ts';
import type { NotebookRow, Store } from './store.ts';
import type { Update } from './telegram-in.ts';

type MessageUpdate = Extract<Update, { kind: 'message' }>;

const MAX_LISTED = 30;
const STATUS_ICON: Record<Chapter['status'], string> = { todo: '⬜', active: '📖', done: '✅' };

const short = (text: string, max = 80) => (text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text);

/**
 * The Telegram commands (decisions 18–20, 42, 43, 57, 61). Replies go out as bot messages through `say`; commands are
 * never saved as notes. Quiz and conversation commands are filled in by later steps through the hooks.
 */
export function createCommands(deps: {
  notebooks: Notebooks;
  store: Pick<Store, 'openQuestions' | 'closeQuestion' | 'noteByTelegramId'>;
  say: (text: string, replyToNoteId?: number | null) => Promise<void>;
  log: Logger;
  /** After /notebook new: asks for the material, with Yes and No (decision 57) */
  notebookCreated?: (notebook: NotebookRow) => Promise<void>;
  /** /onboarding: starts it once the material is ready, or resumes it (decision 61) */
  onboarding?: () => Promise<void>;
  /** /quiz (step 12) */
  quiz?: (args: string) => Promise<void>;
  /** /help: the help text inside a new help conversation, then the agent's help event (decision 70) */
  help?: () => Promise<void>;
  /** /stop (step 11); returns false when no conversation is open */
  stop?: () => Promise<boolean>;
}) {
  const { notebooks, store, say, log } = deps;

  async function notebook(args: string) {
    if (!args) {
      const all = await notebooks.list();
      if (!all.length) return say('No notebooks yet. Create one with /notebook new <title>.');
      const lines = all.map((nb) => `• ${nb.slug}: ${nb.title}${nb.current ? ' (current)' : ''}${nb.status === 'completed' ? ' ✅ completed' : ''}`);
      return say(['📚 Notebooks:', ...lines, '', 'Switch with /notebook <slug>, or start one with /notebook new <title>.'].join('\n'));
    }
    const [first, ...rest] = args.split(/\s+/);
    if (first!.toLowerCase() === 'new') {
      const nb = await notebooks.create(rest.join(' '));
      await say(`📓 Created ${nb.title} (${nb.slug}). It's now the current notebook, with its folder in ${notebooks.folder(nb.slug)}.`);
      await deps.notebookCreated?.(nb);
      return;
    }
    const before = await notebooks.current();
    if (before?.slug === args) return say(`${before.title} is already the current notebook.`);
    const nb = await notebooks.switchTo(args);
    if (!nb) return say(`There's no notebook called "${args}". /notebook lists them.`);
    const chapter = nb.chapters.find((c) => c.n === nb.activeChapter);
    return say(`📓 Switched to ${nb.title}.${chapter ? ` Active chapter: ${chapter.n}. ${chapter.name}.` : ''}`);
  }

  async function chapter(args: string) {
    if (!args) {
      const nb = await notebooks.requireCurrent();
      if (!nb.chapters.length) return say(`${nb.title} has no chapters yet. Ask Cornellius to set up its material.`);
      const lines = nb.chapters.map((c) => `${STATUS_ICON[c.status]} ${c.n}. ${c.name}${c.n === nb.activeChapter ? '  ← active' : ''}`);
      return say([`📖 ${nb.title}:`, ...lines, '', 'Open one with /chapter <n>; finish the active one with /chapter done.'].join('\n'));
    }
    if (args.toLowerCase() === 'done') {
      await notebooks.finishChapter({
        announce: ({ notebook: nb, chapter: ch, completed }) => say(`✅ Chapter ${ch.n}. ${ch.name} is done.${completed ? `\n🎉 That was the last one: ${nb.title} is completed.` : ''}`),
      });
      return;
    }
    if (!/^\d+$/.test(args)) return say('Use /chapter (list), /chapter <n> (open chapter n) or /chapter done.');
    await notebooks.openChapter(Number(args), { announce: ({ chapter: ch }) => say(`📖 Chapter ${ch.n}. ${ch.name} is now the active chapter.`) });
  }

  async function questions() {
    const nb = await notebooks.current();
    const open = await store.openQuestions(nb?.id ?? null);
    const where = nb ? ` in ${nb.title}` : '';
    if (!open.length) return say(`No open questions${where}.`);
    const lines = open.slice(0, MAX_LISTED).map((q) => `• ${short(q.title || q.body || '(empty)')}`);
    if (open.length > MAX_LISTED) lines.push(`…and ${open.length - MAX_LISTED} more.`);
    return say([`❓ Open questions${where} (${open.length}):`, ...lines].join('\n'));
  }

  async function close(update: MessageUpdate) {
    const target = update.replyToMessageId ? await store.noteByTelegramId(update.replyToMessageId) : null;
    if (!target || target.type !== 'question') return say('Send /close as a reply to the question you want to close.');
    if (target.status === 'closed') return say('That question is already closed.', target.id);
    await store.closeQuestion(target.id);
    log.info({ noteId: target.id }, 'question closed');
    return say('✔️ Question closed.', target.id);
  }

  async function handle(command: Command, args: string, update: MessageUpdate) {
    try {
      switch (command) {
        case 'notebook':
          return await notebook(args);
        case 'chapter':
          return await chapter(args);
        case 'questions':
          return await questions();
        case 'close':
          return await close(update);
        case 'quiz':
          if (deps.quiz) return await deps.quiz(args);
          return await say("Quizzes aren't available yet.");
        case 'onboarding':
          if (deps.onboarding) return await deps.onboarding();
          return await say("Onboarding isn't available yet.");
        case 'help':
          if (deps.help) return await deps.help();
          return await say(helpText());
        case 'stop':
          if (deps.stop && (await deps.stop())) return;
          return await say('No conversation is open.');
        default: {
          // Every command in COMMANDS (and so in the menu) must have a case above
          const unhandled: never = command;
          return await say(`/${String(unhandled)} isn't available.`);
        }
      }
    } catch (err) {
      if (err instanceof UserError) return say(err.message);
      log.error({ err, command }, 'command failed');
      return say(`⚠️ /${command} failed. Please try again in a moment.`);
    }
  }

  return { handle };
}

export type Commands = ReturnType<typeof createCommands>;
