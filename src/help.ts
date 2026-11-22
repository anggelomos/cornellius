import { COMMAND_DESCRIPTIONS, COMMANDS } from './parse.ts';

/** The first line of the /help message; a conversation whose first message starts with it is a help conversation */
export const HELP_TITLE = 'ℹ️ Cómo funciona Cornellius';

/** /help (decision 70): a few lines on how it works, the command list from the registry, and that help mode is on */
export function helpText() {
  return [
    HELP_TITLE,
    '• /notebook new <título> crea un cuaderno. Envía el material (PDF) a Cornellius en su chat de Grok y, cuando esté listo, responde aquí el onboarding.',
    '• Notas: «- » concepto, «!» acción, «?» pregunta; sin prefijo, nota. Empieza con @ para preguntarle al tutor.',
    '• «título -: texto» (o «título :- texto») le pone título a la nota.',
    '• /chapter <n> abre un capítulo; al abrirlo y al terminarlo te ofrece un quiz.',
    '',
    'Comandos:',
    ...COMMANDS.map((c) => `/${c} — ${COMMAND_DESCRIPTIONS[c]}`),
    '',
    '💬 Modo ayuda: pregúntame aquí cómo usar Cornellius, sin @. /stop para salir.',
  ].join('\n');
}

/** The reply to a command the bot doesn't know */
export const unknownCommandText = () => `No conozco ese comando. Comandos: ${COMMANDS.map((c) => `/${c}`).join(', ')}. /help explica cómo funciona Cornellius.`;
