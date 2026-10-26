import express, { Router } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { validate } from '../../middleware/validate.js';
import { requireAuth } from '../../middleware/auth.js';
import { workspaceAccess } from '../../middleware/workspace.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import { currency, isoDate, money, pageQuery, uuid } from '../../utils/schemas.js';
import * as svc from './service.js';

const METHODS = ['bank_transfer', 'card', 'cash', 'upi', 'other'];

export const paymentBody = z.object({
  periodId: uuid.optional(),
  amount: money,
  currency: currency.optional(),
  paymentDate: isoDate,
  method: z.enum(METHODS),
  transactionRef: z.string().trim().max(200).nullable().optional(),
  notes: z.string().trim().max(2000).nullable().optional(),
});

const ids = z.object({ workspaceId: uuid, paymentId: uuid });

/** Mounted at /workspaces/:workspaceId/payments */
export const paymentRouter = Router({ mergeParams: true });
paymentRouter.use(requireAuth);

paymentRouter.get('/', workspaceAccess('payment.read'),
  validate({ query: z.object({
    ...pageQuery, renewalId: uuid.optional(), from: isoDate.optional(), to: isoDate.optional(),
    method: z.enum(METHODS).optional(), currency: currency.optional(),
    q: z.string().trim().max(100).optional(),
    sort: z.enum(Object.keys(svc.PAYMENT_SORTS)).optional(), order: z.enum(['asc', 'desc']).optional(),
    includeVoided: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  }) }),
  asyncHandler(async (req, res) => {
    const { items, totals, meta } = await svc.list(req.workspace, req.query);
    ok(res, { items, totals }, meta);
  }));

paymentRouter.get('/:paymentId', workspaceAccess('payment.read'), validate({ params: ids }),
  asyncHandler(async (req, res) => ok(res, await svc.getOne(req.workspace, req.params.paymentId))));

paymentRouter.post('/:paymentId/correct', workspaceAccess('payment.write', { assignee: true }),
  validate({ params: ids, body: paymentBody.omit({ periodId: true }).partial().extend({ reason: z.string().trim().min(1).max(500) }) }),
  asyncHandler(async (req, res) => created(res, await svc.correct(req.workspace, req.user, req.params.paymentId, req.body, req.ip))));

paymentRouter.put('/:paymentId/receipt', workspaceAccess('payment.write', { assignee: true }), validate({ params: ids }),
  express.raw({ type: svc.RECEIPT_TYPES, limit: `${env.MAX_UPLOAD_MB}mb` }),
  asyncHandler(async (req, res) => { await svc.saveReceipt(req.workspace, req.user, req.params.paymentId, req.body, req.ip); ok(res, { saved: true }); }));

// receipts are private: only authenticated workspace members can download, never a static dir
paymentRouter.get('/:paymentId/receipt', workspaceAccess('payment.read'), validate({ params: ids }),
  asyncHandler(async (req, res) => {
    const { data, mime } = await svc.readReceipt(req.workspace, req.params.paymentId);
    res.set({ 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'attachment; filename="receipt"', 'Cache-Control': 'private, no-store' });
    res.send(data);
  }));
