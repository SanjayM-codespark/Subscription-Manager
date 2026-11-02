import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { requireAuth } from '../../middleware/auth.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import { currency, email, isoDate, money, pageQuery, phone, uuid } from '../../utils/schemas.js';
import { optionalPageQuery } from '../../utils/pagination.js';
import { audit } from '../../services/audit.js';
import { assertFeatureForRead } from '../../services/entitlements.js';
import { can } from '../../utils/permissions.js';
import { toCsv } from '../reports/service.js';
import { clientAccess } from './common.js';
import * as clients from './clients.js';
import * as services from './services.js';
import * as insight from './insight.js';

const text = (max) => z.string().trim().max(max).nullable().optional();
const orNull = (schema) => z.union([schema, z.literal('').transform(() => null)]).nullable().optional();
const emails = z.array(email).max(10).default([]);

const clientBody = z.object({
  companyName: z.string().trim().min(1).max(200),
  logoUrl: orNull(z.string().trim().url().max(2048, 'The link is too long (2048 characters at most)').refine((u) => /^https?:\/\//i.test(u), 'Use an http(s) link')),
  contactPerson: z.string().trim().min(1).max(200),
  primaryEmail: email,
  secondaryEmail: orNull(email),
  phone,
  altPhone: orNull(phone),
  address: text(500), city: text(100), state: text(100), country: text(100),
  gstNumber: text(30),
  websiteUrl: orNull(z.string().trim().url().max(2048, 'The link is too long (2048 characters at most)')),
  status: z.enum(['active', 'inactive']).optional(),
  notes: text(4000),
});

const contactBody = z.object({
  name: z.string().trim().min(1).max(200), email, phone: orNull(phone), jobTitle: text(100), receivesRenewalEmails: z.boolean().optional(),
});

const period = z.enum(['monthly', 'quarterly', 'half_yearly', 'yearly', 'custom']);
const serviceBase = z.object({
  clientId: uuid,
  name: z.string().trim().min(1).max(250),
  categoryId: uuid.nullable().optional(),
  description: text(4000), provider: text(250), domainName: text(253),
  reference: z.string().max(500).nullable().optional(),
  purchaseDate: isoDate.nullable().optional(),
  startDate: isoDate, expiryDate: isoDate,
  renewalPeriod: period,
  customIntervalMonths: z.coerce.number().int().min(1).max(600).nullable().optional(),
  amount: money, currency: currency.optional(), taxAmount: money.optional(),
  responsibleUserId: uuid.nullable().optional(),
  clientContactId: uuid.nullable().optional(),
  clientNotificationEmails: emails, internalNotificationEmails: emails,
  autoRenewal: z.boolean().optional(),
  notes: text(4000),
});
const serviceCreate = serviceBase
  .refine((d) => d.expiryDate >= d.startDate, { path: ['expiryDate'], message: 'The expiry date cannot be before the start date' })
  .refine((d) => (d.renewalPeriod === 'custom') === (d.customIntervalMonths != null), { path: ['customIntervalMonths'], message: 'Required only for a custom period' });
const serviceUpdate = serviceBase.omit({ clientId: true }).partial().refine((d) => Object.keys(d).length > 0, 'No changes supplied');

const method = z.enum(['bank_transfer', 'upi', 'cash', 'cheque', 'other']);
const paymentFields = {
  paymentDate: isoDate, amount: money, method,
  transactionRef: text(200), invoiceNumber: text(100), notes: text(2000),
};
const paymentBody = z.object({ ...paymentFields, currency: currency.optional(), status: z.enum(['pending', 'paid', 'partially_paid', 'failed', 'refunded']).default('paid') });
const renewBody = z.object({
  expectedExpiryDate: isoDate.optional(),
  startDate: isoDate.optional(), newExpiryDate: isoDate.optional(),
  amount: money.optional(), taxAmount: money.optional(),
  // a renewal is recorded only once the client has paid; the payment goes in with it
  payment: z.object({ ...paymentFields, status: z.enum(['paid', 'partially_paid']).default('paid') }),
});

const days = z.array(z.coerce.number().int().min(-365).max(365)).min(1, 'Add at least one reminder').max(20);
const settingsBody = z.object({
  clientReminderDays: days, internalReminderDays: days, internalEmails: z.array(email).max(20).default([]),
  notifyClients: z.boolean(), notifyInternal: z.boolean(),
  expiringSoonDays: z.coerce.number().int().min(1).max(365).default(30),
  senderName: text(120), emailSignature: text(500),
});

const WS = z.object({ workspaceId: uuid });
const asc = z.enum(['asc', 'desc']);

export const clientRouter = Router({ mergeParams: true });
clientRouter.use(requireAuth);

// ------------------------------------------------------------ clients
clientRouter.get('/clients', ...clientAccess('clients.read'),
  validate({ query: z.object({ ...pageQuery, q: z.string().trim().max(100).optional(), status: z.enum(['active', 'inactive']).optional(),
    sort: z.enum(['name', 'created', 'number', 'services', 'expiry']).default('name'), order: asc.default('asc') }) }),
  asyncHandler(async (req, res) => { const { items, meta } = await clients.list(req.workspace, req.query); ok(res, items, meta); }));

clientRouter.get('/clients/options', ...clientAccess('clients.read'), asyncHandler(async (req, res) => ok(res, await clients.options(req.workspace))));

clientRouter.post('/clients', ...clientAccess('clients.write'), validate({ body: clientBody }),
  asyncHandler(async (req, res) => created(res, await clients.create(req.workspace, req.user, req.body, req.ip))));

const clientIds = z.object({ workspaceId: uuid, clientId: uuid });

clientRouter.get('/clients/:clientId', ...clientAccess('clients.read'), validate({ params: clientIds }),
  asyncHandler(async (req, res) => ok(res, await clients.getOne(req.workspace, req.params.clientId))));

clientRouter.patch('/clients/:clientId', ...clientAccess('clients.write'),
  validate({ params: clientIds, body: clientBody.partial().refine((d) => Object.keys(d).length > 0, 'No changes supplied') }),
  asyncHandler(async (req, res) => ok(res, await clients.update(req.workspace, req.user, req.params.clientId, req.body))));

clientRouter.get('/clients/:clientId/contacts', ...clientAccess('clients.read'), validate({ params: clientIds }),
  asyncHandler(async (req, res) => ok(res, await clients.listContacts(req.workspace, req.params.clientId))));
clientRouter.post('/clients/:clientId/contacts', ...clientAccess('clients.write'), validate({ params: clientIds, body: contactBody }),
  asyncHandler(async (req, res) => created(res, await clients.addContact(req.workspace, req.user, req.params.clientId, req.body))));
clientRouter.patch('/clients/:clientId/contacts/:contactId', ...clientAccess('clients.write'),
  validate({ params: clientIds.extend({ contactId: uuid }), body: contactBody.partial().extend({ isActive: z.boolean().optional() }).refine((d) => Object.keys(d).length > 0, 'No changes supplied') }),
  asyncHandler(async (req, res) => ok(res, await clients.updateContact(req.workspace, req.user, req.params.clientId, req.params.contactId, req.body))));
clientRouter.delete('/clients/:clientId/contacts/:contactId', ...clientAccess('clients.write'), validate({ params: clientIds.extend({ contactId: uuid }) }),
  asyncHandler(async (req, res) => ok(res, await clients.removeContact(req.workspace, req.user, req.params.clientId, req.params.contactId))));

clientRouter.get('/clients/:clientId/notification-preferences', ...clientAccess('clients.read'), validate({ params: clientIds }),
  asyncHandler(async (req, res) => ok(res, await clients.preferences(req.workspace, req.params.clientId))));
clientRouter.put('/clients/:clientId/notification-preferences', ...clientAccess('clients.write'),
  validate({ params: clientIds, body: z.object({ emailEnabled: z.boolean(), pushEnabled: z.boolean().optional(), consentNote: text(500) }) }),
  asyncHandler(async (req, res) => ok(res, await clients.savePreferences(req.workspace, req.user, req.params.clientId, req.body))));

clientRouter.get('/clients/:clientId/activity', ...clientAccess('clients.read'), validate({ params: clientIds, query: z.object(pageQuery) }),
  asyncHandler(async (req, res) => { const { items, meta } = await clients.activity(req.workspace, req.params.clientId, req.query); ok(res, items, meta); }));

// ----------------------------------------------------------- services
clientRouter.get('/client-services', ...clientAccess('clients.read'),
  validate({ query: z.object({
    ...pageQuery, q: z.string().trim().max(100).optional(), clientId: uuid.optional(), categoryId: uuid.optional(), assignedUserId: uuid.optional(),
    status: z.enum(['active', 'expiring_soon', 'expired', 'renewal_pending', 'renewed', 'cancelled']).optional(),
    window: z.enum(['overdue', 'today', '7', '30']).optional(), expiryFrom: isoDate.optional(), expiryTo: isoDate.optional(),
    sort: z.enum(['expiry', 'name', 'client', 'amount', 'created', 'number']).default('expiry'), order: asc.default('asc'),
  }) }),
  asyncHandler(async (req, res) => { const { items, meta } = await services.list(req.workspace, req.query); ok(res, items, meta); }));

clientRouter.get('/client-services/calendar', ...clientAccess('clients.read'),
  validate({ query: z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM') }) }),
  asyncHandler(async (req, res) => ok(res, await services.calendar(req.workspace, req.query.month))));

clientRouter.post('/client-services', ...clientAccess('clients.write'), validate({ body: serviceCreate }),
  asyncHandler(async (req, res) => created(res, await services.create(req.workspace, req.user, req.body, req.ip))));

const svcIds = z.object({ workspaceId: uuid, serviceId: uuid });

clientRouter.get('/client-services/:serviceId', ...clientAccess('clients.read'), validate({ params: svcIds }),
  asyncHandler(async (req, res) => ok(res, await services.getOne(req.workspace, req.params.serviceId))));
clientRouter.patch('/client-services/:serviceId', ...clientAccess('clients.write'), validate({ params: svcIds, body: serviceUpdate }),
  asyncHandler(async (req, res) => ok(res, await services.update(req.workspace, req.user, req.params.serviceId, req.body, req.ip))));
clientRouter.post('/client-services/:serviceId/cancel', ...clientAccess('clients.write'), validate({ params: svcIds }),
  asyncHandler(async (req, res) => ok(res, await services.cancel(req.workspace, req.user, req.params.serviceId, req.ip))));
clientRouter.post('/client-services/:serviceId/reactivate', ...clientAccess('clients.write'), validate({ params: svcIds }),
  asyncHandler(async (req, res) => ok(res, await services.reactivate(req.workspace, req.user, req.params.serviceId))));
clientRouter.post('/client-services/:serviceId/renewal-pending', ...clientAccess('clients.write'),
  validate({ params: svcIds, body: z.object({ pending: z.boolean() }) }),
  asyncHandler(async (req, res) => ok(res, await services.setPending(req.workspace, req.user, req.params.serviceId, req.body.pending))));
clientRouter.post('/client-services/:serviceId/renew', ...clientAccess('clients.write'), validate({ params: svcIds, body: renewBody }),
  asyncHandler(async (req, res) => created(res, await services.renew(req.workspace, req.user, req.params.serviceId, req.body, req.ip))));
clientRouter.get('/client-services/:serviceId/history', ...clientAccess('clients.read'), validate({ params: svcIds }),
  asyncHandler(async (req, res) => ok(res, await services.serviceHistory(req.workspace, req.params.serviceId))));
clientRouter.get('/client-services/:serviceId/reference', ...clientAccess('clients.write'), validate({ params: svcIds }),
  asyncHandler(async (req, res) => { res.set('Cache-Control', 'private, no-store'); ok(res, await services.revealReference(req.workspace, req.user, req.params.serviceId)); }));
clientRouter.post('/client-services/:serviceId/send-reminder', ...clientAccess('clients.write'),
  validate({ params: svcIds, body: z.object({ audience: z.enum(['client', 'internal', 'both']).default('both') }) }),
  asyncHandler(async (req, res) => ok(res, await services.resend(req.workspace, req.user, req.params.serviceId, req.body.audience))));

// ------------------------------------------------- renewal terms + payments
clientRouter.get('/service-renewals', ...clientAccess('clients.read'),
  validate({ query: z.object({ ...pageQuery, q: z.string().trim().max(100).optional(), clientId: uuid.optional(), serviceId: uuid.optional(),
    status: z.enum(['current', 'renewed', 'cancelled']).optional(), sort: z.enum(['start', 'end', 'amount', 'client', 'number']).default('end'), order: asc.default('desc') }) }),
  asyncHandler(async (req, res) => { const { items, meta } = await services.listTerms(req.workspace, req.query); ok(res, items, meta); }));

clientRouter.post('/service-renewals/:termId/payments', ...clientAccess('clients.write'),
  validate({ params: z.object({ workspaceId: uuid, termId: uuid }), body: paymentBody }),
  asyncHandler(async (req, res) => created(res, await services.recordPayment(req.workspace, req.user, req.params.termId, req.body))));

clientRouter.get('/renewal-payments', ...clientAccess('clients.read'),
  validate({ query: z.object({ ...pageQuery, q: z.string().trim().max(100).optional(), clientId: uuid.optional(), serviceId: uuid.optional(),
    status: z.enum(['pending', 'paid', 'partially_paid', 'failed', 'refunded']).optional(), method: method.optional(),
    from: isoDate.optional(), to: isoDate.optional(), sort: z.enum(['date', 'amount', 'created', 'client', 'number']).default('date'), order: asc.default('desc') }) }),
  asyncHandler(async (req, res) => { const out = await services.listPayments(req.workspace, req.query); ok(res, { items: out.items, totals: out.totals }, out.meta); }));

clientRouter.patch('/renewal-payments/:paymentId', ...clientAccess('clients.write'),
  validate({ params: z.object({ workspaceId: uuid, paymentId: uuid }),
    body: z.object({ status: z.enum(['pending', 'paid', 'partially_paid', 'failed', 'refunded']).optional(), notes: text(2000), transactionRef: text(200), invoiceNumber: text(100) })
      .refine((d) => Object.keys(d).length > 0, 'No changes supplied') }),
  asyncHandler(async (req, res) => ok(res, await services.updatePayment(req.workspace, req.user, req.params.paymentId, req.body))));

// ------------------------------------------------- service categories
clientRouter.get('/service-categories', ...clientAccess('clients.read'),
  validate({ query: z.object({ includeInactive: z.enum(['true', 'false']).default('false') }) }),
  asyncHandler(async (req, res) => ok(res, await services.listCategories(req.workspace, { includeInactive: req.query.includeInactive === 'true' && can(req.workspace.role, 'clients.manage') }))));
clientRouter.post('/service-categories', ...clientAccess('clients.manage'), validate({ body: z.object({ name: z.string().trim().min(1).max(100) }) }),
  asyncHandler(async (req, res) => created(res, await services.createCategory(req.workspace, req.user, req.body.name))));
clientRouter.patch('/service-categories/:categoryId', ...clientAccess('clients.manage'),
  validate({ params: z.object({ workspaceId: uuid, categoryId: uuid }), body: z.object({ name: z.string().trim().min(1).max(100).optional(), isActive: z.boolean().optional() }).refine((d) => Object.keys(d).length > 0, 'No changes supplied') }),
  asyncHandler(async (req, res) => ok(res, await services.updateCategory(req.workspace, req.user, req.params.categoryId, req.body))));
clientRouter.delete('/service-categories/:categoryId', ...clientAccess('clients.manage'), validate({ params: z.object({ workspaceId: uuid, categoryId: uuid }) }),
  asyncHandler(async (req, res) => ok(res, await services.removeCategory(req.workspace, req.user, req.params.categoryId))));

// ------------------------------------------------- notifications + settings
clientRouter.get('/client-notifications', ...clientAccess('clients.read'),
  validate({ query: z.object({ ...pageQuery, q: z.string().trim().max(100).optional(), channel: z.enum(['email', 'push', 'in_app']).default('email'),
    audience: z.enum(['client', 'internal']).optional(), clientId: uuid.optional(), serviceId: uuid.optional(),
    status: z.enum(['pending', 'processing', 'sent', 'failed', 'cancelled', 'skipped']).optional(),
    sort: z.enum(['created', 'status', 'client', 'number']).default('created'), order: asc.default('desc') }) }),
  asyncHandler(async (req, res) => {
    const all = can(req.workspace.role, 'clients.manage');
    const { items, meta } = await insight.listNotifications(req.workspace, req.user, all, req.query);
    ok(res, items, meta);
  }));
clientRouter.post('/client-notifications/:notificationId/retry', ...clientAccess('clients.write'), validate({ params: z.object({ workspaceId: uuid, notificationId: uuid }) }),
  asyncHandler(async (req, res) => ok(res, await insight.retryNotification(req.workspace, req.user, req.params.notificationId))));

clientRouter.get('/client-settings', ...clientAccess('clients.read'), asyncHandler(async (req, res) => ok(res, await insight.getSettings(req.workspace))));
clientRouter.put('/client-settings', ...clientAccess('clients.manage'), validate({ body: settingsBody }),
  asyncHandler(async (req, res) => ok(res, await insight.saveSettings(req.workspace, req.user, req.body))));

// ------------------------------------------------- dashboard + reports
clientRouter.get('/client-dashboard', ...clientAccess('clients.read'),
  validate({ query: z.object({ clientId: uuid.optional(), categoryId: uuid.optional(), assignedUserId: uuid.optional(),
    status: z.enum(['active', 'expiring_soon', 'expired', 'renewal_pending', 'renewed', 'cancelled']).optional(), from: isoDate.optional(), to: isoDate.optional() }) }),
  asyncHandler(async (req, res) => ok(res, await insight.dashboard(req.workspace, req.query))));

clientRouter.get('/client-reports', ...clientAccess('clients.read'), asyncHandler(async (req, res) => ok(res, insight.reportCatalog())));
clientRouter.get('/client-reports/:type', ...clientAccess('clients.read'),
  validate({
    params: z.object({ workspaceId: uuid, type: z.enum(Object.keys(insight.REPORTS)) }),
    query: z.object({ format: z.enum(['json', 'csv']).default('json'), from: isoDate.optional(), to: isoDate.optional(), clientId: uuid.optional(),
      categoryId: uuid.optional(), assignedUserId: uuid.optional(), currency: currency.optional() }),
  }),
  asyncHandler(async (req, res) => {
    const ent = req.workspace.entitlements;
    assertFeatureForRead(ent, 'advancedReports');
    if (req.query.format === 'csv') assertFeatureForRead(ent, 'csvExport');
    const report = await insight.runReport(req.workspace, req.params.type, req.query);
    if (req.query.format === 'csv') {
      await audit(null, { workspaceId: req.workspace.id, actorId: req.user.id, action: 'client_report.exported', entityType: 'report', entityId: req.params.type, ip: req.ip });
      res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="client-${req.params.type}-${report.generatedAt.slice(0, 10)}.csv"`, 'Cache-Control': 'private, no-store' });
      return res.send(toCsv(report));
    }
    ok(res, report);
  }));
