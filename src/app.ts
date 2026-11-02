import express, { type RequestHandler } from 'express';

/** The HTTP app: /health and /telegram so far; /mcp and /internal come in later steps */
export function createApp(routes: { telegram?: RequestHandler } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });
  if (routes.telegram) app.post('/telegram', express.json({ limit: '1mb' }), routes.telegram);
  return app;
}
