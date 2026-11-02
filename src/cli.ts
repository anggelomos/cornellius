#!/usr/bin/env node
/**
 * The cornellius CLI (decision 40), run by the Cornellius Grok bot on lomos-local:
 *
 *   cornellius quiz create <file.json>   create the quiz, publish its page and send me the link
 *   cornellius quiz grade <file.json>    save the grades; the service computes the score and updates the page
 *
 * It's a thin client: it reads the agent's temporary file, posts it to the service on loopback with the internal
 * token from the repo's .env, prints the result as JSON, and deletes the file on success.
 * Exit codes: 0 done, 1 bad usage or file, 2 refused by the service (the message says why), 3 service unreachable or failing.
 */
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ENV_FILE = fileURLToPath(new URL('../.env', import.meta.url));
const USAGE = 'Usage: cornellius quiz create <file.json> | cornellius quiz grade <file.json>';

class CliError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/** KEY=value lines; only the keys the CLI needs */
export function readEnv(text: string) {
  const env: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (m) env[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, '$2');
  }
  return env;
}

export async function run(argv: string[], opts: { envText?: string; fetch?: typeof fetch } = {}) {
  const [group, action, file] = argv;
  if (group !== 'quiz' || (action !== 'create' && action !== 'grade') || !file) throw new CliError(1, USAGE);

  let body: unknown;
  try {
    body = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new CliError(1, `Can't read ${file} as JSON: ${(err as Error).message}`);
  }
  let path = '/internal/quizzes';
  if (action === 'grade') {
    const id = (body as { quiz_id?: unknown })?.quiz_id;
    if (!Number.isSafeInteger(id) || (id as number) <= 0) throw new CliError(1, `${file} needs a quiz_id (a positive number).`);
    path = `/internal/quizzes/${id}/grade`;
  }

  const env = readEnv(opts.envText ?? fs.readFileSync(ENV_FILE, 'utf8'));
  if (!env.INTERNAL_TOKEN) throw new CliError(3, `INTERNAL_TOKEN is missing from ${ENV_FILE}.`);
  const url = `http://127.0.0.1:${env.PORT || '8788'}${path}`;

  let res: Response;
  try {
    res = await (opts.fetch ?? fetch)(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${env.INTERNAL_TOKEN}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
  } catch (err) {
    throw new CliError(3, `The Cornellius service isn't answering on ${url}: ${(err as Error).message}`);
  }
  const result = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (res.status === 400) throw new CliError(2, String(result.error ?? 'Refused by the service.'));
  if (!res.ok) throw new CliError(3, `The service failed (${res.status}): ${String(result.error ?? res.statusText)}`);

  fs.rmSync(file, { force: true });
  return result;
}

if (import.meta.main) {
  run(process.argv.slice(2)).then(
    (result) => console.log(JSON.stringify(result, null, 2)),
    (err) => {
      console.error(err.message);
      process.exit(err instanceof CliError ? err.code : 3);
    },
  );
}
