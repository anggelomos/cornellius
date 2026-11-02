import express, { type RequestHandler, type Router } from 'express';

/** The HTTP app: /health, /telegram and /mcp (public through the tunnel) and /internal (loopback only, for the CLI) */
export function createApp(routes: { telegram?: RequestHandler; mcp?: Router; internal?: Router } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.get('/health', (_req, res) => {
    res.json({ ok: true });
  });
  if (routes.telegram) app.post('/telegram', express.json({ limit: '1mb' }), routes.telegram);
  if (routes.mcp) app.use('/mcp', routes.mcp);
  if (routes.internal) app.use('/internal', routes.internal);
  return app;
}
