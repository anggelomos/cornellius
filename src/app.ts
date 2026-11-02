import express from 'express';

/** The HTTP app. Step 1 has only the health check; /telegram, /mcp and /internal come in later steps. */
export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });
  return app;
}
