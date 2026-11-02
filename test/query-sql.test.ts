import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkReadOnlySql, codeOnly } from '../src/query-sql.ts';

const allowed = [
  ['SELECT count(*) FROM notes', 'SELECT count(*) FROM notes'],
  ['select type, count(*) from notes group by type;', 'select type, count(*) from notes group by type'],
  ['  WITH q AS (SELECT * FROM notes WHERE type = \'question\') SELECT count(*) FROM q ;  ', "WITH q AS (SELECT * FROM notes WHERE type = 'question') SELECT count(*) FROM q"],
  ["SELECT 'a;b' AS s", "SELECT 'a;b' AS s"],
  ["SELECT * FROM notes WHERE body ILIKE '%delete this%'", "SELECT * FROM notes WHERE body ILIKE '%delete this%'"],
  ['SELECT "update" FROM (SELECT 1 AS "update") t', 'SELECT "update" FROM (SELECT 1 AS "update") t'],
  ['SELECT 1 -- ; drop table notes\n', 'SELECT 1 -- ; drop table notes'],
  ['SELECT $$;insert$$', 'SELECT $$;insert$$'],
  ["SELECT E'it\\'s; fine'", "SELECT E'it\\'s; fine'"],
  ['SELECT created_at, updated_at FROM x OFFSET 5', 'SELECT created_at, updated_at FROM x OFFSET 5'],
] as const;

for (const [sql, expected] of allowed) {
  test(`query_sql allows ${JSON.stringify(sql)}`, () => {
    assert.deepEqual(checkReadOnlySql(sql), { ok: true, sql: expected });
  });
}

const refused = [
  ['', /Empty query/],
  ['DELETE FROM notes', /Only SELECT/],
  ['UPDATE notes SET body = 1', /Only SELECT/],
  ['SELECT 1; SELECT 2', /one statement/],
  ["SELECT 1; DROP TABLE notes; --", /one statement/],
  ['WITH d AS (DELETE FROM notes RETURNING *) SELECT * FROM d', /DELETE/],
  ['SELECT * INTO new_table FROM notes', /INTO/],
  ['SELECT * FROM notes FOR UPDATE', /UPDATE/],
  ['EXPLAIN ANALYZE SELECT 1', /Only SELECT/],
  ['SET statement_timeout = 0', /Only SELECT/],
  ["SELECT set_config('x', 'y', false); RESET ALL", /one statement/],
  ['/* comment */ CREATE TABLE x (id int)', /Only SELECT/],
] as const;

for (const [sql, reason] of refused) {
  test(`query_sql refuses ${JSON.stringify(sql)}`, () => {
    const r = checkReadOnlySql(sql);
    assert.equal(r.ok, false);
    assert.match((r as { reason: string }).reason, reason);
  });
}

test('codeOnly blanks strings, identifiers and comments', () => {
  assert.equal(codeOnly(`SELECT 'x;y', "a;b", $t$;$t$ /* ; /* nested */ ; */ -- ;\nFROM t`), `SELECT '', "", ''    \nFROM t`);
});
