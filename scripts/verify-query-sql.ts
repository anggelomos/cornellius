/**
 * Checks the query_sql guardrails against the live database as cornellius_ro (build plan step 10).
 * Uses a 2 s timeout for the slow-query check instead of the real 30 s.
 *
 * Usage: node --env-file=.env scripts/verify-query-sql.ts
 */
import { createQueryRunner } from '../src/query-sql.ts';

const silent = { info() {}, warn() {}, error() {}, debug() {} };
const runner = createQueryRunner({ url: process.env.QUERY_DATABASE_URL!, log: silent as never, timeoutMs: 2_000 });
const checks: [string, boolean, string][] = [];
const outcome = async (sql: string) => runner.run(sql).then((r) => ({ ok: true as const, r }), (e: Error) => ({ ok: false as const, e: e.message }));

const counts = await outcome('SELECT type, count(*) AS n FROM notes GROUP BY type ORDER BY type');
checks.push(['reads cornellius tables', counts.ok, counts.ok ? `${counts.r.row_count} rows` : counts.e]);

const many = await outcome('SELECT g FROM generate_series(1, 500) g');
checks.push(['caps at 200 rows with cut_off', many.ok && many.r.row_count === 200 && many.r.cut_off, many.ok ? `${many.r.row_count} rows, cut_off=${many.r.cut_off}` : many.e]);

for (const [name, sql, expect] of [
  ['refuses a write before the DB', 'DELETE FROM notes', /Only SELECT/],
  ['refuses a second statement', 'SELECT 1; SELECT 2', /one statement/],
  ['refuses a data-modifying WITH', 'WITH d AS (DELETE FROM notes RETURNING *) SELECT * FROM d', /DELETE/],
  ['refuses another schema (journal)', 'SELECT * FROM journal.messages LIMIT 1', /permission denied/],
  ['times out a slow query', 'SELECT pg_sleep(5)', /statement timeout/],
  ['read-only even through a function', "SELECT nextval('cornellius.notes_id_seq')", /read-only|permission denied/],
] as const) {
  const r = await outcome(sql);
  checks.push([name, !r.ok && expect.test(r.e), r.ok ? 'was allowed' : r.e]);
}
await runner.close();

for (const [name, ok, detail] of checks) console.log(`${ok ? 'ok  ' : 'FAIL'} ${name} (${detail})`);
const failed = checks.filter((c) => !c[1]).length;
console.log(failed ? `${failed} check(s) failed` : `all ${checks.length} checks passed`);
process.exit(failed ? 1 : 0);
