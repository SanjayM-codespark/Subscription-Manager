import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { corsOrigins, env } from './config/env.js';
import { pool } from './config/db.js';
import { errorHandler, notFoundHandler } from './middleware/error.js';
import { apiRouter } from './routes.js';
import { handleWebhook } from './modules/billing/payments.js';
import { asyncHandler } from './utils/http.js';

export function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  // the web app is served from here too, so its policy must allow the two outside services the pages use:
  // api.country.is (visitor country for pricing) and Razorpay Checkout
  // Razorpay's bank/UPI pages open in a popup that must reach back to the checkout, which the default
  // same-origin opener policy forbids (the popup stays blank and the payment never finishes)
  app.use(helmet({
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
    contentSecurityPolicy: {
      directives: {
        ...helmet.contentSecurityPolicy.getDefaultDirectives(),
        'script-src': ["'self'", 'https://checkout.razorpay.com'],
        'connect-src': ["'self'", 'https://api.country.is', 'https://api.razorpay.com', 'https://lumberjack.razorpay.com'],
        'frame-src': ["'self'", 'https://api.razorpay.com', 'https://checkout.razorpay.com'],
      },
    },
  }));
  app.use(cors({ origin: corsOrigins, credentials: true }));
  // everything lives on one router so it can be mounted under BASE_PATH
  const root = express.Router();
  // Razorpay signs the exact bytes it sends, so this one route must read the raw body before any JSON parsing.
  root.post('/api/v1/payments/webhook', express.raw({ type: () => true, limit: '1mb' }), asyncHandler(async (req, res) => {
    const r = await handleWebhook(req.body, req.get('x-razorpay-signature'), req.get('x-razorpay-event-id'));
    res.json({ received: true, duplicate: r.duplicate });
  }));
  root.use(express.json({ limit: '100kb' }));
  root.use(cookieParser());

  root.get('/health', async (_req, res) => {
    try { await pool.query('SELECT 1'); res.json({ status: 'ok' }); }
    catch { res.status(503).json({ status: 'degraded' }); }
  });
  root.use('/api/v1', apiRouter);

  // serve the built web app (and its index.html fallback for client-side routes) when it is deployed alongside
  const staticDir = path.resolve(env.STATIC_DIR);
  if (fs.existsSync(path.join(staticDir, 'index.html'))) {
    root.use(express.static(staticDir, { index: false }));
    root.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(staticDir, 'index.html')));
  }
  app.use(env.BASE_PATH || '/', root);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
