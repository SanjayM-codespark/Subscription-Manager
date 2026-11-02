import { Router } from 'express';
import { z } from 'zod';
import { query } from '../../config/db.js';
import { validate } from '../../middleware/validate.js';
import { requireAuth } from '../../middleware/auth.js';
import { sensitiveLimiter } from '../../middleware/rate-limit.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import { AppError, forbidden } from '../../utils/errors.js';
import { pageQuery } from '../../utils/pagination.js';
import { choice, requote } from './registration.js';
import { createRegistrationOrder, createUserOrder, registrationStatus, verifyCheckout } from './payments.js';
import { loadRegistration } from './registration.js';
import { marketList, pricingFor } from './pricing.js';
import * as subs from './subscriptions.js';

const countryQuery = z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, 'Use a 2-letter country code').optional();

// ------------------------------------------------------------------ public pricing (mounted at /public)
export const pricingRouter = Router();

/** Published plans with the price for one country. The browser never sends a price; it asks for one. */
pricingRouter.get('/pricing', validate({ query: z.object({ country: countryQuery }) }),
  asyncHandler(async (req, res) => { res.set('Cache-Control', 'no-cache'); ok(res, await pricingFor({ query }, req.query.country)); }));

pricingRouter.get('/plans', asyncHandler(async (_req, res) => {
  const p = await pricingFor({ query }, null);
  ok(res, p.plans.map(({ prices, ...plan }) => plan));
}));

pricingRouter.get('/markets', asyncHandler(async (_req, res) => ok(res, await marketList({ query }))));

// ------------------------------------------------------------------ checkout (public: the resume token is the credential)
export const checkoutRouter = Router();
checkoutRouter.use(sensitiveLimiter);

const regRef = { registrationId: z.string().uuid(), resumeToken: z.string().min(10).max(200) };

checkoutRouter.post('/create-order',
  validate({ body: z.object({ ...regRef, expectedTotalMinor: z.number().int().positive().optional(), expectedCurrency: z.string().length(3).optional() }) }),
  asyncHandler(async (req, res) => created(res, await createRegistrationOrder(req.body))));

checkoutRouter.post('/requote',
  validate({ body: z.object({ ...regRef, ...Object.fromEntries(Object.entries(choice).map(([k, v]) => [k, v.optional()])) }) }),
  asyncHandler(async (req, res) => ok(res, await requote(req.body))));

const proof = { razorpay_order_id: z.string().min(5).max(64), razorpay_payment_id: z.string().min(5).max(64), razorpay_signature: z.string().min(10).max(200) };

checkoutRouter.post('/verify', validate({ body: z.object({ ...regRef, ...proof }) }),
  asyncHandler(async (req, res) => {
    const b = req.body;
    const result = await verifyCheckout(
      { orderId: b.razorpay_order_id, paymentId: b.razorpay_payment_id, signature: b.razorpay_signature },
      async (tx) => {
        if (!tx.registration_id || tx.registration_id !== b.registrationId) throw forbidden('This payment does not belong to this registration');
        await loadRegistration({ query }, b.registrationId, b.resumeToken); // proves this browser started the registration
      },
    );
    ok(res, result);
  }));

checkoutRouter.post('/status', validate({ body: z.object(regRef) }), asyncHandler(async (req, res) => ok(res, await registrationStatus(req.body))));

// ------------------------------------------------------------------ the signed-in customer
checkoutRouter.get('/me', requireAuth, validate({ query: z.object(pageQuery) }),
  asyncHandler(async (req, res) => { const r = await subs.myPayments(req.user.id, req.query); ok(res, r.items, r.meta); }));

export const subscriptionRouter = Router();
subscriptionRouter.use(requireAuth);

subscriptionRouter.get('/me', asyncHandler(async (req, res) => ok(res, await subs.getMine(req.user.id))));

subscriptionRouter.get('/me/history', validate({ query: z.object(pageQuery) }),
  asyncHandler(async (req, res) => { const r = await subs.history(req.user.id, req.query); ok(res, r.items, r.meta); }));

/** Renew, upgrade or downgrade: a new quote and order for this customer. */
subscriptionRouter.post('/me/checkout', sensitiveLimiter,
  validate({ body: z.object({ ...choice, countryCode: choice.countryCode.optional() }) }),
  asyncHandler(async (req, res) => created(res, await createUserOrder(req.user, req.body))));

subscriptionRouter.post('/me/verify', sensitiveLimiter, validate({ body: z.object(proof) }),
  asyncHandler(async (req, res) => {
    const b = req.body;
    ok(res, await verifyCheckout({ orderId: b.razorpay_order_id, paymentId: b.razorpay_payment_id, signature: b.razorpay_signature }, async (tx) => {
      if (tx.user_id !== req.user.id) throw new AppError(404, 'NOT_FOUND', 'Payment not found');
    }));
  }));

subscriptionRouter.post('/me/cancel', sensitiveLimiter, asyncHandler(async (req, res) => { await subs.cancel(req.user.id); ok(res, await subs.getMine(req.user.id)); }));
subscriptionRouter.post('/me/resume', sensitiveLimiter, asyncHandler(async (req, res) => { await subs.resume(req.user.id); ok(res, await subs.getMine(req.user.id)); }));
