import { Router } from 'express';
import { z } from 'zod';
import { env, isProd } from '../../config/env.js';
import { validate } from '../../middleware/validate.js';
import { requireAuth, SESSION_COOKIE } from '../../middleware/auth.js';
import { authLimiter, sensitiveLimiter } from '../../middleware/rate-limit.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import { isValidTimezone } from '../../utils/dates.js';
import { email, password, phone } from '../../utils/schemas.js';
import { registerPending, registerPendingBody } from '../billing/registration.js';
import * as svc from './service.js';
import { previewInvitation } from '../workspaces/service.js';

export { password, phone };
const currency = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, 'Use a 3-letter currency code');
const timezone = z.string().refine(isValidTimezone, 'Unknown timezone');

const cookieOpts = () => ({
  httpOnly: true,
  sameSite: 'lax',
  secure: env.COOKIE_SECURE ? env.COOKIE_SECURE === 'true' : isProd,
  path: '/',
  maxAge: env.SESSION_TTL_DAYS * 86400 * 1000,
});
const ctx = (req) => ({ ip: req.ip, userAgent: req.get('user-agent') });

export const authRouter = Router();

authRouter.post('/register', authLimiter,
  validate({ body: z.object({
    email, password, fullName: z.string().trim().min(1).max(200), phone,
    inviteToken: z.string().min(10).max(200).optional(),
    timezone: timezone.default('UTC'), currency: currency.default('USD'),
  }) }),
  asyncHandler(async (req, res) => created(res, { user: await svc.register(req.body, req.ip) })));

// The only way for a new customer to sign up: pick a plan, then pay. Creates a pending registration, never a user.
authRouter.post('/register-pending', authLimiter, validate({ body: registerPendingBody }),
  asyncHandler(async (req, res) => created(res, await registerPending(req.body, req.ip))));

authRouter.post('/verify-email', authLimiter,
  validate({ body: z.object({ token: z.string().min(10).max(200) }) }),
  asyncHandler(async (req, res) => { await svc.verifyEmail(req.body.token); ok(res, { verified: true }); }));

authRouter.post('/resend-verification-email', sensitiveLimiter,
  validate({ body: z.object({ email }) }),
  asyncHandler(async (req, res) => {
    await svc.resendVerificationByEmail(req.body.email);
    ok(res, { message: 'If that account is waiting for verification, a new link has been sent.' });
  }));

authRouter.post('/login', authLimiter,
  validate({ body: z.object({ email, password: z.string().min(1).max(128) }) }),
  asyncHandler(async (req, res) => {
    const { token, csrf, user } = await svc.login(req.body, ctx(req));
    res.cookie(SESSION_COOKIE, token, cookieOpts());
    ok(res, { user, csrfToken: csrf });
  }));

authRouter.get('/invitation-preview', authLimiter,
  validate({ query: z.object({ token: z.string().min(10).max(200) }) }),
  asyncHandler(async (req, res) => ok(res, await previewInvitation(req.query.token))));

authRouter.post('/forgot-password', sensitiveLimiter,
  validate({ body: z.object({ email }) }),
  asyncHandler(async (req, res) => {
    await svc.forgotPassword(req.body.email);
    ok(res, { message: 'If that email is registered, a reset link has been sent.' });
  }));

authRouter.post('/reset-password', sensitiveLimiter,
  validate({ body: z.object({ token: z.string().min(10).max(200), password }) }),
  asyncHandler(async (req, res) => { await svc.resetPassword(req.body.token, req.body.password, req.ip); ok(res, { reset: true }); }));

// ---- authenticated
authRouter.use(requireAuth);

authRouter.get('/me', asyncHandler(async (req, res) => ok(res, await svc.me(req.user.id, req.sessionId))));

authRouter.post('/logout', asyncHandler(async (req, res) => {
  await svc.logout(req.sessionId);
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  ok(res, { loggedOut: true });
}));

authRouter.post('/resend-verification', sensitiveLimiter,
  asyncHandler(async (req, res) => { await svc.resendVerification(req.user.id); ok(res, { sent: true }); }));

authRouter.post('/change-password', sensitiveLimiter,
  validate({ body: z.object({ currentPassword: z.string().min(1).max(128), newPassword: password }) }),
  asyncHandler(async (req, res) => {
    await svc.changePassword(req.user.id, req.sessionId, req.body, req.ip);
    ok(res, { changed: true });
  }));

authRouter.patch('/profile',
  validate({ body: z.object({
    fullName: z.string().trim().min(1).max(200).optional(),
    phone: phone.nullable().optional(),
  }) }),
  asyncHandler(async (req, res) => ok(res, { user: await svc.updateProfile(req.user.id, req.body) })));

authRouter.get('/sessions', asyncHandler(async (req, res) => ok(res, await svc.listSessions(req.user.id, req.sessionId))));

authRouter.delete('/sessions/:id',
  validate({ params: z.object({ id: z.string().uuid() }) }),
  asyncHandler(async (req, res) => { await svc.revokeSession(req.user.id, req.params.id); ok(res, { revoked: true }); }));

authRouter.post('/deactivate', sensitiveLimiter,
  validate({ body: z.object({ password: z.string().min(1).max(128) }) }),
  asyncHandler(async (req, res) => {
    await svc.deactivateAccount(req.user.id, req.body.password, req.ip);
    res.clearCookie(SESSION_COOKIE, { path: '/' });
    ok(res, { deactivated: true });
  }));
