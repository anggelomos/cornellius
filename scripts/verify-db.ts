/**
 * Checks Cornellius's roles against the live database (build plan steps 3 and 4). Read-only apart from writes
 * it expects to be refused, inside transactions that are rolled back.
 *
 * Usage: node --env-file=.env scripts/verify-db.ts
 */
import pg from 'pg';

type Check = { name: string; ok: boolean; detail?: string };
const checks: Check[] = [];
const check = (name: string, ok: boolean, detail?: string) => checks.push({ name, ok, detail });

async function connect(url: string | undefined, name: string) {
  if (!url || url.includes('<password>')) throw new Error(`${name} is not set in .env`);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
}

/** Runs a statement that must be refused, in a transaction that is always rolled back */
async function refused(client: pg.Client, sql: string) {
  await client.query('BEGIN');
  try {
    await client.query(sql);
    return { refused: false, error: '' };
  } catch (err) {
    return { refused: true, error: (err as Error).message };
  } finally {
    await client.query('ROLLBACK');
  }
}

const one = async (client: pg.Client, sql: string) => (await client.query(sql)).rows[0];

/**
 * Tables and views outside cornellius and the system catalogs that this role could read. Both the schema and the
 * table must be open to it: e.g. extensions.pg_stat_statements is granted to PUBLIC, but the extensions schema isn't.
 */
const readableElsewhere = `
  SELECT count(*)::int AS n, coalesce(string_agg(table_schema || '.' || table_name, ', '), '') AS names
  FROM (SELECT c.relname AS table_name, n.nspname AS table_schema
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f')
          AND n.nspname NOT IN ('cornellius', 'pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
          AND has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT')) t`;

async function main() {
  const app = await connect(process.env.DATABASE_URL, 'DATABASE_URL');
  const ro = await connect(process.env.QUERY_DATABASE_URL, 'QUERY_DATABASE_URL');
  try {
    check('app role logs in as cornellius', (await one(app, 'SELECT current_user AS u')).u === 'cornellius');
    check('read-only role logs in as cornellius_ro', (await one(ro, 'SELECT current_user AS u')).u === 'cornellius_ro');

    const owner = await one(app, "SELECT pg_get_userbyid(nspowner) AS o FROM pg_namespace WHERE nspname = 'cornellius'");
    check('schema cornellius is owned by cornellius', owner?.o === 'cornellius');
    const appPriv = await one(app, "SELECT has_database_privilege(current_database(), 'CREATE') AS create_schema, has_schema_privilege('public', 'CREATE') AS create_public");
    check('app role cannot create schemas', appPriv.create_schema === false);
    check('app role cannot create in public', appPriv.create_public === false);

    const settings = await one(ro, 'SELECT current_setting(\'default_transaction_read_only\') AS r, current_setting(\'statement_timeout\') AS t, current_setting(\'search_path\') AS p');
    check('read-only role: transactions read-only by default', settings.r === 'on');
    check('read-only role: 30 s statement timeout', settings.t === '30s', settings.t);
    check('read-only role: search_path is cornellius', settings.p === 'cornellius', settings.p);
    const roPriv = await one(ro, "SELECT has_schema_privilege('cornellius', 'USAGE') AS usage, has_schema_privilege('cornellius', 'CREATE') AS create");
    check('read-only role has USAGE on cornellius', roPriv.usage === true);
    check('read-only role cannot create in cornellius', roPriv.create === false);

    for (const [name, client] of [['app role', app], ['read-only role', ro]] as const) {
      const r = await one(client, readableElsewhere);
      check(`${name} can read no table outside cornellius`, r.n === 0, r.names);
      const journal = await refused(client, 'SELECT 1 FROM journal.messages LIMIT 1');
      check(`${name} is refused journal.messages`, journal.refused, journal.error);
    }

    // Step 4: once the tables exist, the read-only role reads each one and can't write any
    const tables = (await app.query("SELECT tablename FROM pg_tables WHERE schemaname = 'cornellius' AND tablename NOT LIKE '\\_\\_%' ORDER BY 1")).rows.map((r) => r.tablename as string);
    for (const t of tables) {
      const read = await refused(ro, `SELECT 1 FROM cornellius.${t} LIMIT 1`);
      check(`read-only role reads cornellius.${t}`, !read.refused, read.error);
      const write = await refused(ro, `DELETE FROM cornellius.${t}`);
      check(`read-only role cannot write cornellius.${t}`, write.refused, write.error);
    }
    const create = await refused(ro, 'CREATE TABLE cornellius.ro_probe (id int)');
    check('read-only role cannot create tables', create.refused, create.error);
    if (tables.length) console.log(`Tables in cornellius: ${tables.join(', ')}`);
  } finally {
    await app.end();
    await ro.end();
  }

  for (const c of checks) console.log(`${c.ok ? 'ok  ' : 'FAIL'} ${c.name}${!c.ok && c.detail ? ` (${c.detail})` : ''}`);
  const failed = checks.filter((c) => !c.ok).length;
  console.log(failed ? `${failed} check(s) failed` : `all ${checks.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

await main();
