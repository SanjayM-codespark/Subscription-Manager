import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../../middleware/validate.js';
import { requireAuth } from '../../middleware/auth.js';
import { workspaceAccess } from '../../middleware/workspace.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import { isValidTimezone } from '../../utils/dates.js';
import { optionalPageQuery } from '../../utils/pagination.js';
import * as svc from './service.js';

const currency = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, 'Use a 3-letter currency code');
const timezone = z.string().refine(isValidTimezone, 'Unknown timezone');
const uuid = z.string().uuid();
const profile = z.object({
  website: z.string().url().max(300).optional(),
  address: z.string().max(500).optional(),
  phone: z.string().max(40).optional(),
  contactEmail: z.string().email().max(254).optional(),
}).strict();

export const workspaceRouter = Router();
workspaceRouter.use(requireAuth);

workspaceRouter.get('/', asyncHandler(async (req, res) => ok(res, await svc.listMine(req.user.id))));

workspaceRouter.post('/',
  validate({ body: z.object({ name: z.string().trim().min(1).max(200), timezone: timezone.default('UTC'), currency: currency.default('USD'), profile: profile.optional() }) }),
  asyncHandler(async (req, res) => created(res, await svc.createCompany(req.user, req.body, req.ip))));

// invitation acceptance is user-scoped, not workspace-scoped
workspaceRouter.post('/invitations/accept',
  validate({ body: z.object({ token: z.string().min(10).max(200) }) }),
  asyncHandler(async (req, res) => ok(res, await svc.acceptInvitation(req.user, req.body.token, req.ip))));

const ws = '/:workspaceId';

workspaceRouter.get(ws, workspaceAccess('renewal.read', { allowSuspended: true }),
  asyncHandler(async (req, res) => ok(res, await svc.get(req.workspace.id, req.workspace.role))));

// What this workspace's subscription allows and how much of it is used (drives the plan banner and disabled buttons).
workspaceRouter.get(`${ws}/entitlements`, workspaceAccess('renewal.read', { allowSuspended: true }),
  asyncHandler(async (req, res) => ok(res, await svc.entitlementSummary(req.workspace, req.user.id))));

workspaceRouter.patch(ws, workspaceAccess('workspace.update'),
  validate({ body: z.object({ name: z.string().trim().min(1).max(200).optional(), timezone: timezone.optional(), currency: currency.optional(), profile: profile.optional() }) }),
  asyncHandler(async (req, res) => ok(res, await svc.update(req.workspace.id, { id: req.user.id, role: req.workspace.role }, req.body, req.ip))));

workspaceRouter.delete(ws, workspaceAccess('workspace.delete', { allowRestricted: true }),
  asyncHandler(async (req, res) => { await svc.archive(req.workspace, req.user.id, req.ip); ok(res, { archived: true }); }));

workspaceRouter.post(`${ws}/transfer-ownership`, workspaceAccess('workspace.transfer', { allowRestricted: true }),
  validate({ body: z.object({ userId: uuid }) }),
  asyncHandler(async (req, res) => { await svc.transferOwnership(req.workspace, req.user.id, req.body.userId, req.ip); ok(res, { transferred: true }); }));

// ---- members
workspaceRouter.get(`${ws}/members`, workspaceAccess('members.read'), validate({ query: z.object(optionalPageQuery) }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await svc.listMembers(req.workspace.id, req.query);
    ok(res, items, meta);
  }));

workspaceRouter.patch(`${ws}/members/:userId`, workspaceAccess('members.manage'),
  validate({ params: z.object({ workspaceId: uuid, userId: uuid }), body: z.object({ role: z.enum(['admin', 'manager', 'member']) }) }),
  asyncHandler(async (req, res) => {
    await svc.changeRole(req.workspace, { id: req.user.id, role: req.workspace.role }, req.params.userId, req.body.role, req.ip);
    ok(res, { updated: true });
  }));

workspaceRouter.delete(`${ws}/members/:userId`, workspaceAccess('members.manage', { allowRestricted: true }),
  validate({ params: z.object({ workspaceId: uuid, userId: uuid }) }),
  asyncHandler(async (req, res) => {
    await svc.removeMember(req.workspace, { id: req.user.id, role: req.workspace.role }, req.params.userId, req.ip);
    ok(res, { removed: true });
  }));

// any member may leave (non-owners)
workspaceRouter.post(`${ws}/leave`, workspaceAccess('members.read', { allowRestricted: true }),
  asyncHandler(async (req, res) => {
    await svc.removeMember(req.workspace, { id: req.user.id, role: req.workspace.role }, req.user.id, req.ip);
    ok(res, { left: true });
  }));

// ---- invitations
workspaceRouter.get(`${ws}/invitations`, workspaceAccess('invitations.manage'), validate({ query: z.object(optionalPageQuery) }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await svc.listInvitations(req.workspace.id, req.query);
    ok(res, items, meta);
  }));

workspaceRouter.post(`${ws}/invitations`, workspaceAccess('invitations.manage'),
  validate({ body: z.object({ email: z.string().trim().toLowerCase().email().max(254), role: z.enum(['admin', 'manager', 'member']).default('member') }) }),
  asyncHandler(async (req, res) => created(res, await svc.createInvitation(req.workspace, { id: req.user.id, role: req.workspace.role }, req.body, req.ip))));

workspaceRouter.delete(`${ws}/invitations/:invitationId`, workspaceAccess('invitations.manage', { allowRestricted: true }),
  validate({ params: z.object({ workspaceId: uuid, invitationId: uuid }) }),
  asyncHandler(async (req, res) => { await svc.revokeInvitation(req.workspace, req.user.id, req.params.invitationId, req.ip); ok(res, { revoked: true }); }));
