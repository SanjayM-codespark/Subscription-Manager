import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { requireAuth } from '../../middleware/auth.js';
import { workspaceAccess } from '../../middleware/workspace.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import { currency, isoDate, money, pageQuery, uuid } from '../../utils/schemas.js';
import { todayIn } from '../../utils/dates.js';
import { paymentBody } from '../payments/routes.js';
import * as payments from '../payments/service.js';
import * as svc from './service.js';

const text = (max) => z.string().trim().max(max).nullable().optional();

const base = z.object({
  name: z.string().trim().min(1).max(250),
  categoryId: uuid.nullable().optional(),
  vendor: text(250),
  description: text(4000),
  referenceNumber: text(200),
  startDate: isoDate,
  expiryDate: isoDate,
  frequency: z.enum(['one_time', 'monthly', 'quarterly', 'semi_annual', 'yearly', 'custom']),
  customIntervalMonths: z.coerce.number().int().min(1).max(600).nullable().optional(),
  expectedCost: money.optional(),
  currency: currency.optional(),
  autoRenew: z.boolean().optional(),
  assignedUserId: uuid.nullable().optional(),
  ownerUserId: uuid.nullable().optional(),
  contactName: text(200),
  contactEmail: z.string().trim().email().max(254).nullable().optional(),
  contactPhone: text(40),
  notes: text(4000),
});

const createBody = base.refine((d) => d.expiryDate >= d.startDate, { path: ['expiryDate'], message: 'Expiry date cannot be before the start date' })
  .refine((d) => (d.frequency === 'custom') === (d.customIntervalMonths != null), { path: ['customIntervalMonths'], message: 'Required only for custom frequency' });

const ids = z.object({ workspaceId: uuid, renewalId: uuid });

export const renewalRouter = Router({ mergeParams: true });
renewalRouter.use(requireAuth);

renewalRouter.get('/', workspaceAccess('renewal.read'),
  validate({ query: z.object({
    ...pageQuery,
    q: z.string().trim().max(100).optional(),
    categoryId: uuid.optional(),
    assignedUserId: uuid.optional(),
    status: z.enum(['active', 'cancelled', 'archived']).optional(),
    condition: z.enum(['upcoming', 'due_today', 'expired', 'renewed']).optional(),
    expiryFrom: isoDate.optional(),
    expiryTo: isoDate.optional(),
    sort: z.enum(['expiry', 'name', 'cost', 'created']).default('expiry'),
    order: z.enum(['asc', 'desc']).default('asc'),
  }) }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await svc.list(req.workspace, req.query);
    ok(res, items, meta);
  }));

renewalRouter.post('/', workspaceAccess('renewal.write'), validate({ body: createBody }),
  asyncHandler(async (req, res) => created(res, await svc.create(req.workspace, req.user, req.body, req.ip))));

renewalRouter.post('/bulk', workspaceAccess('renewal.write'),
  validate({ body: z.object({ ids: z.array(uuid).min(1).max(100), action: z.enum(['cancel', 'archive']) }) }),
  asyncHandler(async (req, res) => ok(res, await svc.bulk(req.workspace, req.user, req.body, req.ip))));

renewalRouter.get('/:renewalId', workspaceAccess('renewal.read'), validate({ params: ids }),
  asyncHandler(async (req, res) => ok(res, await svc.getOne(req.workspace, req.params.renewalId))));

renewalRouter.patch('/:renewalId', workspaceAccess('renewal.write'),
  validate({ params: ids, body: base.partial().refine((d) => Object.keys(d).length > 0, 'No changes supplied') }),
  asyncHandler(async (req, res) => ok(res, await svc.update(req.workspace, req.user, req.params.renewalId, req.body, req.ip))));

renewalRouter.post('/:renewalId/cancel', workspaceAccess('renewal.write'), validate({ params: ids }),
  asyncHandler(async (req, res) => ok(res, await svc.cancel(req.workspace, req.user, req.params.renewalId, req.ip))));

renewalRouter.post('/:renewalId/archive', workspaceAccess('renewal.write'), validate({ params: ids }),
  asyncHandler(async (req, res) => ok(res, await svc.archive(req.workspace, req.user, req.params.renewalId, req.ip))));

renewalRouter.post('/:renewalId/complete', workspaceAccess('renewal.complete', { assignee: true }),
  validate({ params: ids, body: z.object({
    payment: paymentBody.omit({ periodId: true }).partial({ amount: true, paymentDate: true }).optional(),
    nextCost: money.optional(),
  }) }),
  asyncHandler(async (req, res) => {
    const input = { ...req.body };
    if (input.payment) {
      // sensible defaults: paid today (workspace tz) for the recorded cost
      const cur = await svc.getOne(req.workspace, req.params.renewalId);
      input.payment.paymentDate ??= todayIn(req.workspace.timezone);
      input.payment.amount ??= cur.expectedCost;
    }
    ok(res, await svc.complete(req.workspace, req.user, req.params.renewalId, input, req.ip));
  }));

renewalRouter.get('/:renewalId/periods', workspaceAccess('renewal.read'), validate({ params: ids }),
  asyncHandler(async (req, res) => ok(res, await svc.listPeriods(req.workspace, req.params.renewalId))));

renewalRouter.get('/:renewalId/payments', workspaceAccess('payment.read'), validate({ params: ids }),
  asyncHandler(async (req, res) => {
    const out = await payments.list(req.workspace, { renewalId: req.params.renewalId, page: 1, pageSize: 100, includeVoided: true });
    ok(res, { items: out.items, totals: out.totals });
  }));

renewalRouter.post('/:renewalId/payments', workspaceAccess('payment.write', { assignee: true }),
  validate({ params: ids, body: paymentBody }),
  asyncHandler(async (req, res) => created(res, await payments.record(req.workspace, req.user, req.params.renewalId, req.body, req.ip))));
