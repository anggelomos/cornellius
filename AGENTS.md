# Cornellius

Cornellius is a study-notes agent: notes sent through Telegram go into a self-hosted Supabase, and a Grok bot is the agent engine.

## Sources of truth

- Notion design doc: https://app.notion.com/p/40941ab983668105bc5fcedde13fc37c
- Notion idea page: https://app.notion.com/p/40941ab983668138aa54ed1f1fa1eef0
- Planning lives in the notes folder `~/Projects/1.ongoing/cornellius-notes` (not this repo):
  - `build-plan.md`: the approved build plan.
  - `documentation/cornellius-decisions-v2.md`: current decisions (supersedes v1).
- Keep notes and planning out of this repo.

## Data rules

- Use the shared self-hosted Supabase (Postgres) on lomos-local.
- Cornellius owns its own Postgres schema, `cornellius`. Never use `public`.
- Use a dedicated app role for Cornellius, plus a separate read-only role for `query_sql`.
- Schema changes go only through ORM migrations, committed in this repo.
- Cornellius is the only migration owner of the `cornellius` schema.

## Git rules

- Commit to `main` locally with plain, descriptive messages.
- Do NOT add a remote, push, deploy, or apply migrations to the production database without the user's OK.
- Never force-push.

## Handoff

- Keep handoff notes in `tasks/build-v1/status.md`.
