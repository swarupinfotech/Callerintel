import { Router } from 'express';
import { PORTAL_CSS, PORTAL_HTML, PORTAL_JS } from '../../portal/assets';

/**
 * Serves the self-hosted developer portal. Routes are mounted at the
 * application root so `/` renders the portal instead of the API 404 handler.
 * Assets are inline strings; the strict CSP set in app.ts allows only
 * same-origin scripts and styles.
 */
export function createPortalRouter(): Router {
  const router = Router();

  const sendHtml = (_req: unknown, res: import('express').Response): void => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).send(PORTAL_HTML);
  };

  router.get('/', sendHtml);
  router.get('/portal', sendHtml);
  router.get('/portal/', sendHtml);

  router.get('/portal/app.js', (_req, res) => {
    res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.status(200).send(PORTAL_JS);
  });

  router.get('/portal/styles.css', (_req, res) => {
    res.setHeader('Content-Type', 'text/css; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.status(200).send(PORTAL_CSS);
  });

  return router;
}
