/** The note types I write; agent_reply and bot_message are only for outgoing messages */
export type MyNoteType = 'concept' | 'action' | 'question' | 'note';

/** Every command the bot handles, in the order of Telegram's command menu (decision 69) */
export const COMMANDS = ['notebook', 'chapter', 'quiz', 'questions', 'close', 'onboarding', 'help', 'stop'] as const;
export type Command = (typeof COMMANDS)[number];

/** The command menu's descriptions (shown when typing "/"); one per command, so the menu can't drift from the handlers */
export const COMMAND_DESCRIPTIONS: Record<Command, string> = {
  notebook: 'Ver, cambiar o crear cuadernos (/notebook new <título>)',
  chapter: 'Ver capítulos, abrir uno (/chapter <n>) o terminarlo (/chapter done)',
  quiz: 'Pedir un quiz del capítulo activo (/quiz pre o /quiz post)',
  questions: 'Ver las preguntas abiertas del cuaderno',
  close: 'Cerrar una pregunta (respóndele con /close)',
  onboarding: 'Empezar o retomar el onboarding del cuaderno',
  help: 'Cómo funciona Cornellius; luego pregunta lo que quieras',
  stop: 'Terminar la conversación con Cornellius',
};

/** The menu as Telegram's setMyCommands takes it */
export const commandMenu = () => COMMANDS.map((command) => ({ command, description: COMMAND_DESCRIPTIONS[command] }));

export type Parsed =
  | { kind: 'command'; command: Command; args: string }
  | { kind: 'unknown_command'; name: string }
  | { kind: 'note'; type: MyNoteType; body: string; wake: boolean; title?: string };

/**
 * `title -: body` or `title :- body`: a title on one line, then ` -: ` or ` :- ` (or the separator and a line break),
 * then the body. The first separator of either kind wins
 */
const TITLE_SEPARATOR = /^([^\n]*?\S)[ \t]+(?:-:|:-)\s+(\S[\s\S]*)$/;

const COMMAND = /^\/([A-Za-z_]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/;

/**
 * Reads one message (decisions 5, 8, 20, 44):
 * - `/name args` (or `/name@bot args`) is a command, never a note
 * - prefixes `- ` concept, `!` action, `?` question, none a plain note; the prefix is stripped. A `-` must be
 *   followed by a space or `@`, so `-5 degrees` stays a plain note
 * - `@` wakes the agent when it starts the message or follows the prefix (with or without a space between) and is
 *   itself followed by whitespace or nothing; it's stripped. `@foo`, emails and a mid-sentence `@` never wake it
 * - `title -: body` or `title :- body` (decisions 71, 73): the text before the first ` -: ` or ` :- ` on the first
 *   line is the note's title, the rest its body. Both must be non-empty, or the text stays as it is
 */
export function parseMessage(text: string): Parsed {
  const trimmed = text.trim();

  const command = COMMAND.exec(trimmed);
  if (command) {
    const name = command[1]!.toLowerCase();
    if ((COMMANDS as readonly string[]).includes(name)) return { kind: 'command', command: name as Command, args: (command[2] ?? '').trim() };
    return { kind: 'unknown_command', name };
  }

  let type: MyNoteType = 'note';
  let rest = trimmed;
  const first = trimmed[0];
  if (first === '-' && /^-(\s|@)/.test(trimmed)) type = 'concept';
  else if (first === '!') type = 'action';
  else if (first === '?') type = 'question';
  if (type !== 'note') rest = trimmed.slice(1).trimStart();

  const wake = /^@(\s|$)/.test(rest);
  const body = (wake ? rest.slice(1) : rest).trim();
  const titled = TITLE_SEPARATOR.exec(body);
  if (titled) return { kind: 'note', type, body: titled[2]!.trim(), wake, title: titled[1]!.trim() };
  return { kind: 'note', type, body, wake };
}
