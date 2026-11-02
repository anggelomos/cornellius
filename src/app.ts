import express, { type RequestHandler, type Router } from 'express';

/** The HTTP app: /health, /telegram and /mcp; /internal comes with the quiz endpoints */
export function createApp(routes: { telegram?: RequestHandler; mcp?: Router } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });
  if (routes.telegram) app.post('/telegram', express.json({ limit: '1mb' }), routes.telegram);
  if (routes.mcp) app.use('/mcp', routes.mcp);
  return app;
}
