# Cornellius

A study-notes service: I write notes to a Telegram bot while I read, the service saves each one in Postgres (schema `cornellius` on the self-hosted Supabase) typed by its prefix, reacts 👍, and wakes the Cornellius Grok bot only when a message starts with `@`. The agent reads the notebook folder in `~/study/`, talks to the service over MCP, and runs pre- and post-chapter quizzes on artifact-hub.

Planning, decisions and handoff notes live outside this repo, in `~/Projects/1.ongoing/cornellius-notes/`.

## Run

```bash
mkdir -p ~/study/notebooks/archived   # before the first start, or Docker creates the mount as root
cp .env.example .env && chmod 600 .env
docker compose up -d --build
curl 127.0.0.1:8788/health
```

- The container uses host networking and listens on `127.0.0.1:8788`. The Cloudflare tunnel points `cornellius.lomos.dev` at it, for `/telegram`, `/mcp` and `/health` only.
- It runs as uid 1000, so the folders it creates in `~/study/` stay mine.

## Storage

- Postgres on the self-hosted Supabase (`~/home-server-configs/homelab-stack/supabase`), reached at `127.0.0.1:5433`. Schema `cornellius`, owned by the login role `cornellius`; the login role `cornellius_ro` can only read it (for the `query_sql` MCP tool: read-only transactions, 30 s timeout).
- `scripts/bootstrap-db.sh` created both roles and the schema once, as `supabase_admin`, and wrote their connection strings into `.env`. It refuses to run again. It doesn't use the homelab `new-project.sh`, which exposes the schema to PostgREST and grants `service_role`.
- Drizzle owns the tables: edit `src/schema.ts`, run `npm run db:generate`, commit `drizzle/`. The service applies pending migrations at startup as `cornellius`, tracked in `cornellius.__drizzle_migrations`. `cornellius` can't create schemas, so `runMigrations` in `src/db.ts` replaces drizzle's migrator, and the `CREATE SCHEMA` drizzle-kit put in the first migration was removed.
- `npm run db:verify` checks the roles' privileges against the live database.
- Backups: the instance's daily whole-database `pg_dump`. Export just this project with `pg_dump -n cornellius`.

## Develop

```bash
npm install
npm test
npm run typecheck
```

Node runs the TypeScript directly (type stripping), with no build step.
