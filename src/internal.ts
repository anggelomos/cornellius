import { timingSafeEqual } from 'node:crypto';
import express from 'express';
import type { Logger } from './log.ts';
import { UserError } from './notebooks.ts';
import type { QuizService } from './quizzes.ts';

function tokenMatches(header: string | undefined, token: string) {
  const expected = Buffer.from(`Bearer ${token}`);
  const given = Buffer.from(header ?? '');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * /internal: the endpoints the cornellius CLI calls on loopback (decision 40). The tunnel doesn't route /internal,
 * and anything that came through Cloudflare (it adds Cf-* headers) gets a 404 here too. Then the token is checked.
 */
export function internalRouter(token: string, deps: { quizzes: Pick<QuizService, 'create' | 'grade'>; log: Logger }) {
  const router = express.Router();
  router.use((req, res, next) => {
    if (Object.keys(req.headers).some((h) => h.startsWith('cf-'))) {
      deps.log.warn({ path: req.path }, 'internal request through the tunnel refused');
      res.sendStatus(404);
      return;
    }
    if (!tokenMatches(req.headers.authorization, token)) {
      deps.log.warn({ path: req.path }, 'internal request rejected: bad or missing token');
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }
    next();
  });
  router.use(express.json({ limit: '1mb' }));

  const handle = (fn: (req: express.Request) => Promise<unknown>): express.RequestHandler => async (req, res) => {
    try {
      res.json(await fn(req));
    } catch (err) {
      if (err instanceof UserError) {
        res.status(400).json({ error: err.message });
        return;
      }
      deps.log.error({ err, path: req.path }, 'internal request failed');
      res.status(500).json({ error: (err as Error).message });
    }
  };

  router.post('/quizzes', handle((req) => deps.quizzes.create(req.body)));
  router.post(
    '/quizzes/:id/grade',
    handle(async (req) => {
      const id = Number(req.params.id);
      if (!Number.isSafeInteger(id) || id <= 0) throw new UserError('The quiz id must be a positive number.');
      return deps.quizzes.grade(id, req.body);
    }),
  );
  return router;
}
