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

## Develop

```bash
npm install
npm test
npm run typecheck
```

Node runs the TypeScript directly (type stripping), with no build step.
