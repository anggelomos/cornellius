/**
 * One-time setup of Cornellius's place in the shared Supabase Postgres (decision 39):
 *  - login role cornellius, owner of schema cornellius (runs the Drizzle migrations)
 *  - login role cornellius_ro, read-only on that schema (used only by the query_sql MCP tool)
 * Runs as supabase_admin through `docker exec supabase-db psql` and touches nothing outside these two roles and
 * the schema: no PostgREST exposure, no service_role grants, no change to PUBLIC privileges.
 *
 * The passwords go straight into .env (mode 600) and are never printed. Postgres only receives SCRAM verifiers,
 * so the plaintext can't end up in its logs. Refuses to run if the roles or the schema exist, or if .env already
 * has real connection strings.
 *
 * Usage: scripts/bootstrap-db.sh
 */
import { spawnSync } from 'node:child_process';
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const ENV_PATH = fileURLToPath(new URL('../.env', import.meta.url));
const CONTAINER = 'supabase-db';
const DB_HOST_URL = '127.0.0.1:5433/postgres';

/** A SCRAM-SHA-256 verifier in the format Postgres stores, so CREATE ROLE never carries the plaintext */
export function scramVerifier(password: string, salt = randomBytes(16), iterations = 4096) {
  const salted = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

export function bootstrapSql(appVerifier: string, roVerifier: string) {
  return `
BEGIN;
CREATE ROLE cornellius LOGIN PASSWORD '${appVerifier}' CONNECTION LIMIT 20;
CREATE ROLE cornellius_ro LOGIN PASSWORD '${roVerifier}' CONNECTION LIMIT 5;
CREATE SCHEMA cornellius AUTHORIZATION cornellius;
ALTER ROLE cornellius SET search_path = cornellius;
GRANT USAGE ON SCHEMA cornellius TO cornellius_ro;
ALTER DEFAULT PRIVILEGES FOR ROLE cornellius IN SCHEMA cornellius GRANT SELECT ON TABLES TO cornellius_ro;
ALTER ROLE cornellius_ro SET default_transaction_read_only = on;
ALTER ROLE cornellius_ro SET statement_timeout = '30s';
ALTER ROLE cornellius_ro SET search_path = cornellius;
COMMIT;
`;
}

/** .env with the two connection strings replaced; every other line is kept as is */
export function withUrls(env: string, appPassword: string, roPassword: string) {
  const lines = env.split('\n');
  const set = (key: string, value: string) => {
    const i = lines.findIndex((l) => l.startsWith(`${key}=`));
    if (i === -1) lines.push(`${key}=${value}`);
    else lines[i] = `${key}=${value}`;
  };
  set('DATABASE_URL', `postgresql://cornellius:${appPassword}@${DB_HOST_URL}`);
  set('QUERY_DATABASE_URL', `postgresql://cornellius_ro:${roPassword}@${DB_HOST_URL}`);
  return lines.join('\n');
}

function psql(sql: string, extra: string[] = []) {
  const r = spawnSync('docker', ['exec', '-i', CONTAINER, 'psql', '-U', 'supabase_admin', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-X', '-q', ...extra], {
    input: sql,
    encoding: 'utf8',
  });
  return { ok: r.status === 0, out: r.stdout.trim(), err: r.stderr.trim() };
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function main() {
  if (!fs.existsSync(ENV_PATH)) fail(`No .env at ${ENV_PATH}; copy .env.example first (chmod 600).`);
  const env = fs.readFileSync(ENV_PATH, 'utf8');
  for (const key of ['DATABASE_URL', 'QUERY_DATABASE_URL']) {
    const line = env.split('\n').find((l) => l.startsWith(`${key}=`));
    if (line && !line.includes('<password>')) fail(`${key} in .env is already set; refusing to bootstrap again.`);
  }

  const existing = psql(
    "SELECT string_agg(name, ', ') FROM (SELECT rolname AS name FROM pg_roles WHERE rolname IN ('cornellius', 'cornellius_ro') " +
      "UNION ALL SELECT 'schema ' || nspname FROM pg_namespace WHERE nspname = 'cornellius') t;",
    ['-At'],
  );
  if (!existing.ok) fail(`Can't reach Postgres in ${CONTAINER}: ${existing.err}`);
  if (existing.out) fail(`Already exists: ${existing.out}. Inspect the database before doing anything else.`);

  const appPassword = randomBytes(32).toString('hex');
  const roPassword = randomBytes(32).toString('hex');

  // Written next to .env first, so the passwords aren't lost if the database step succeeds and the rename fails
  const pending = `${ENV_PATH}.bootstrap`;
  fs.writeFileSync(pending, withUrls(env, appPassword, roPassword), { mode: 0o600 });

  const created = psql(bootstrapSql(scramVerifier(appPassword), scramVerifier(roPassword)));
  if (!created.ok) {
    fs.rmSync(pending);
    fail(`Bootstrap failed, nothing was committed: ${created.err}`);
  }
  fs.renameSync(pending, ENV_PATH);
  fs.chmodSync(ENV_PATH, 0o600);
  console.log('Created roles cornellius and cornellius_ro and schema cornellius; connection strings written to .env (0600).');
}

if (import.meta.main) main();
