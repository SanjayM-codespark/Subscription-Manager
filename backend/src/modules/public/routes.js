import { Router } from 'express';
import { z } from 'zod';
import { query } from '../../config/db.js';
import { validate } from '../../middleware/validate.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { notFound } from '../../utils/errors.js';

/** Unauthenticated, read-only content for the public site. */
export const publicRouter = Router();

export const legalDto = (r) => ({ slug: r.slug, title: r.title, body: r.body, updatedAt: r.updated_at });

publicRouter.get('/legal/:slug', validate({ params: z.object({ slug: z.enum(['privacy', 'terms']) }) }),
  asyncHandler(async (req, res) => {
    const { rows } = await query('SELECT slug, title, body, updated_at FROM legal_pages WHERE slug = $1', [req.params.slug]);
    if (!rows[0]) throw notFound('Page not found');
    res.set('Cache-Control', 'no-cache');
    ok(res, legalDto(rows[0]));
  }));
