import { Router } from 'express';
import { z } from 'zod';
import { query } from '../../config/db.js';
import { validate } from '../../middleware/validate.js';
import { requireAuth } from '../../middleware/auth.js';
import { workspaceAccess } from '../../middleware/workspace.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { currency, isoDate, pageQuery, uuid } from '../../utils/schemas.js';
import { pageRows } from '../../utils/pagination.js';
import { audit } from '../../services/audit.js';
import { assertFeatureForRead, BASIC_REPORTS } from '../../services/entitlements.js';
import * as svc from './service.js';

/** Mounted at /workspaces/:workspaceId */
export const reportRouter = Router({ mergeParams: true });
reportRouter.use(requireAuth);

reportRouter.get('/dashboard', workspaceAccess('renewal.read'),
  asyncHandler(async (req, res) => ok(res, await svc.dashboard(req.workspace, req.user.id))));

reportRouter.get('/reports', workspaceAccess('reports.read'),
  asyncHandler(async (req, res) => ok(res, svc.reportCatalog(req.workspace))));

reportRouter.get('/reports/:type', workspaceAccess('reports.read'),
  validate({
    params: z.object({ workspaceId: uuid, type: z.enum(Object.keys(svc.REPORTS)) }),
    query: z.object({
      format: z.enum(['json', 'csv']).default('json'),
      from: isoDate.optional(), to: isoDate.optional(), categoryId: uuid.optional(),
      status: z.enum(['active', 'cancelled', 'archived', 'current', 'completed', 'lapsed']).optional(),
      assignedUserId: uuid.optional(), currency: currency.optional(),
    }),
  }),
  asyncHandler(async (req, res) => {
    const ent = req.workspace.entitlements;
    if (!BASIC_REPORTS.has(req.params.type)) assertFeatureForRead(ent, 'advancedReports');
    if (req.query.format === 'csv') assertFeatureForRead(ent, 'csvExport');
    const report = await svc.runReport(req.workspace, req.params.type, req.query);
    if (req.query.format === 'csv') {
      await audit(null, { workspaceId: req.workspace.id, actorId: req.user.id, action: 'report.exported', entityType: 'report', entityId: req.params.type, ip: req.ip });
      res.set({
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${req.params.type}-${report.generatedAt.slice(0, 10)}.csv"`,
        'Cache-Control': 'private, no-store',
      });
      return res.send(svc.toCsv(report));
    }
    ok(res, report);
  }));

reportRouter.get('/audit-logs', workspaceAccess('audit.read'),
  validate({ query: z.object({ ...pageQuery, action: z.string().max(100).optional() }) }),
  asyncHandler(async (req, res) => {
    assertFeatureForRead(req.workspace.entitlements, 'auditHistory');
    const params = [req.workspace.id];
    let extra = '';
    if (req.query.action) { params.push(`${req.query.action}%`); extra = ' AND a.action LIKE $2'; }
    const { rows, meta } = await pageRows(
      `SELECT a.id, a.display_no, a.action, a.entity_type, a.entity_id, a.metadata, a.created_at, u.full_name AS actor, COUNT(*) OVER() AS total
         FROM (SELECT l.*, row_number() OVER (ORDER BY l.id) AS display_no FROM audit_logs l WHERE l.workspace_id = $1) a
         LEFT JOIN users u ON u.id = a.actor_user_id WHERE true${extra}
        ORDER BY a.id DESC`,
      params, req.query,
    );
    ok(res, rows.map((r) => ({ id: r.id, number: r.display_no, action: r.action, entityType: r.entity_type, entityId: r.entity_id, metadata: r.metadata, actor: r.actor, createdAt: r.created_at })), meta);
  }));
