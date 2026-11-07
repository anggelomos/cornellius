/**
 * Brings ~/study/ up to the current Markdown templates without losing content (decision 63): untouched skeletons
 * are replaced, filled-in files only get missing sections, missing global files are created. Backups of every
 * changed file go to ~/study/.backups/<stamp>/. Idempotent.
 *
 * Usage: node --env-file=.env scripts/upgrade-study-files.ts [--dry-run]
 */
import pg from 'pg';
import { upgradeStudyDir } from '../src/study-files.ts';

const dryRun = process.argv.includes('--dry-run');
const client = new pg.Client({ connectionString: process.env.QUERY_DATABASE_URL });
await client.connect();
const { rows } = await client.query<{ slug: string; title: string }>('SELECT slug, title FROM notebooks ORDER BY id');
await client.end();
const changes = await upgradeStudyDir(process.env.STUDY_DIR ?? `${process.env.HOME}/study`, rows, { dryRun });
for (const c of changes) console.log(`${dryRun ? '[dry run] ' : ''}${c.action.padEnd(17)} ${c.file}`);
