import pg from 'pg';
import type { Logger } from './log.ts';

export const MAX_ROWS = 200;

/**
 * The SQL with string literals, quoted identifiers and comments blanked out, so keywords and semicolons can be
 * checked on the code alone. Handles '…' (with '' and E'\'' escapes), "…", $tag$…$tag$, -- and nested /* *\/.
 */
export function codeOnly(sql: string) {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const c = sql[i]!;
    const next = sql[i + 1];
    if (c === '-' && next === '-') {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end;
      out += ' ';
    } else if (c === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') (depth++, (i += 2));
        else if (sql[i] === '*' && sql[i + 1] === '/') (depth--, (i += 2));
        else i++;
      }
      out += ' ';
    } else if (c === "'") {
      const escapes = /[eE]$/.test(sql.slice(0, i)) && !/[A-Za-z0-9_][eE]$/.test(sql.slice(0, i));
      i++;
      while (i < sql.length) {
        if (escapes && sql[i] === '\\') i += 2;
        else if (sql[i] === "'" && sql[i + 1] === "'") i += 2;
        else if (sql[i] === "'") break;
        else i++;
      }
      i++;
      out += "''";
    } else if (c === '"') {
      const end = sql.indexOf('"', i + 1);
      i = end === -1 ? sql.length : end + 1;
      out += '""';
    } else if (c === '$' && /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.test(sql.slice(i))) {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))![0];
      const end = sql.indexOf(tag, i + tag.length);
      i = end === -1 ? sql.length : end + tag.length;
      out += "''";
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

/** Writes and other statements that must never get through, even inside a WITH */
const FORBIDDEN = /\b(insert|update|delete|merge|truncate|into|copy|create|alter|drop|grant|revoke|vacuum|analyze|call|do|lock|listen|notify|set|reset|prepare|execute)\b/i;

/**
 * Decision 31: one SELECT or WITH … SELECT per call; anything else is refused before it reaches the database.
 * Returns the statement without its trailing semicolon.
 */
export function checkReadOnlySql(sql: string): { ok: true; sql: string } | { ok: false; reason: string } {
  const trimmed = sql.trim().replace(/;\s*$/, '').trim();
  if (!trimmed) return { ok: false, reason: 'Empty query.' };
  const code = codeOnly(trimmed);
  if (code.includes(';')) return { ok: false, reason: 'Only one statement per call.' };
  const first = /^\s*\(*\s*([A-Za-z]+)/.exec(code)?.[1]?.toLowerCase();
  if (first !== 'select' && first !== 'with') return { ok: false, reason: 'Only SELECT (or WITH … SELECT) queries are allowed.' };
  const bad = FORBIDDEN.exec(code);
  if (bad) return { ok: false, reason: `"${bad[1]!.toUpperCase()}" isn't allowed: query_sql only reads.` };
  return { ok: true, sql: trimmed };
}

export type QueryResult = { columns: string[]; rows: unknown[][]; row_count: number; cut_off: boolean; duration_ms: number };

const plain = (v: unknown) => (v instanceof Date ? v.toISOString() : v);

/**
 * Runs checked queries as cornellius_ro, in a read-only transaction with a statement timeout, capped at 200 rows.
 * Every query is logged with its duration and row count.
 */
export function createQueryRunner(opts: { url: string; log: Logger; timeoutMs?: number; maxRows?: number }) {
  const { log, timeoutMs = 30_000, maxRows = MAX_ROWS } = opts;
  const pool = new pg.Pool({ connectionString: opts.url, max: 2, connectionTimeoutMillis: 5_000 });
  pool.on('error', () => {});

  async function run(sql: string): Promise<QueryResult> {
    const checked = checkReadOnlySql(sql);
    if (!checked.ok) {
      log.info({ query: sql.slice(0, 300), refused: checked.reason }, 'query_sql refused');
      throw new Error(checked.reason);
    }
    const started = Date.now();
    const client = await pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query(`SET LOCAL statement_timeout = ${Math.floor(timeoutMs)}`);
      const res = await client.query({ text: `SELECT * FROM (${checked.sql}\n) AS query_sql LIMIT ${maxRows + 1}`, rowMode: 'array' });
      const cutOff = res.rows.length > maxRows;
      const rows = (res.rows as unknown[][]).slice(0, maxRows).map((r) => r.map(plain));
      const durationMs = Date.now() - started;
      log.info({ query: checked.sql.slice(0, 300), durationMs, rowCount: rows.length, cutOff }, 'query_sql');
      return { columns: res.fields.map((f) => f.name), rows, row_count: rows.length, cut_off: cutOff, duration_ms: durationMs };
    } catch (err) {
      log.info({ query: checked.sql.slice(0, 300), durationMs: Date.now() - started, error: (err as Error).message }, 'query_sql failed');
      throw err;
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  }

  return { run, close: () => pool.end() };
}

export type QueryRunner = ReturnType<typeof createQueryRunner>;
