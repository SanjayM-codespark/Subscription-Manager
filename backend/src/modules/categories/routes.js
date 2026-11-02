import { Router } from 'express';
import { assertWithinLimit, usage } from '../../services/entitlements.js';
import { z } from 'zod';
import { query } from '../../config/db.js';
import { validate } from '../../middleware/validate.js';
import { requireAuth } from '../../middleware/auth.js';
import { workspaceAccess } from '../../middleware/workspace.js';
import { asyncHandler, ok, created } from '../../utils/http.js';
import { notFound, conflict } from '../../utils/errors.js';
import { audit } from '../../services/audit.js';
import { likePattern, optionalPageQuery, pageRows } from '../../utils/pagination.js';

const dto = (r) => ({ id: r.id, number: r.display_no ?? r.seq_no, name: r.name, color: r.color, isSystem: r.workspace_id === null, isActive: r.is_active });
const body = z.object({ name: z.string().trim().min(1).max(100), color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional() });
const idParams = z.object({ workspaceId: z.string().uuid(), categoryId: z.string().uuid() });

export const categoryRouter = Router({ mergeParams: true });
categoryRouter.use(requireAuth);

categoryRouter.get('/', workspaceAccess('renewal.read'), validate({ query: z.object(optionalPageQuery) }), asyncHandler(async (req, res) => {
  const params = [req.workspace.id];
  let search = '';
  if (req.query.q) { params.push(likePattern(req.query.q)); search = ' AND name ILIKE $2'; }
  // numbered before the search so a category keeps its number while you filter
  const base = `FROM (SELECT c.*, row_number() OVER (ORDER BY c.workspace_id IS NULL DESC, c.seq_no) AS display_no
                   FROM categories c WHERE (c.workspace_id = $1 OR c.workspace_id IS NULL) AND c.is_active) x WHERE true${search}`;
  if (!req.query.page) {
    const { rows } = await query(`SELECT * ${base} ORDER BY workspace_id IS NULL DESC, name`, params);
    return ok(res, rows.map(dto));
  }
  const { rows, meta } = await pageRows(`SELECT *, COUNT(*) OVER() AS total ${base} ORDER BY display_no`, params, req.query);
  ok(res, rows.map(dto), meta);
}));

categoryRouter.post('/', workspaceAccess('categories.manage'), validate({ body }), asyncHandler(async (req, res) => {
  assertWithinLimit(req.workspace.entitlements, 'maxCustomCategories', await usage.customCategories({ query }, req.workspace.id));
  const clash = await query(
    `SELECT 1 FROM categories WHERE lower(name) = lower($2) AND (workspace_id = $1 OR workspace_id IS NULL)`,
    [req.workspace.id, req.body.name],
  );
  if (clash.rowCount) throw conflict('A category with this name already exists');
  const { rows } = await query(
    'INSERT INTO categories(workspace_id, name, color) VALUES ($1,$2,$3) RETURNING *',
    [req.workspace.id, req.body.name, req.body.color ?? null],
  );
  await audit(null, { workspaceId: req.workspace.id, actorId: req.user.id, action: 'category.created', entityType: 'category', entityId: rows[0].id, ip: req.ip });
  created(res, dto(rows[0]));
}));

// system categories (workspace_id NULL) can never be modified here
categoryRouter.patch('/:categoryId', workspaceAccess('categories.manage'),
  validate({ params: idParams, body: body.partial() }),
  asyncHandler(async (req, res) => {
    const { rows } = await query(
      `UPDATE categories SET name = COALESCE($3, name), color = CASE WHEN $5 THEN $4 ELSE color END
        WHERE id = $1 AND workspace_id = $2 RETURNING *`,
      [req.params.categoryId, req.workspace.id, req.body.name ?? null, req.body.color ?? null, req.body.color !== undefined],
    );
    if (!rows[0]) throw notFound('Category not found');
    ok(res, dto(rows[0]));
  }));

categoryRouter.delete('/:categoryId', workspaceAccess('categories.manage'),
  validate({ params: idParams }),
  asyncHandler(async (req, res) => {
    const inUse = await query('SELECT 1 FROM renewals WHERE category_id = $1 AND workspace_id = $2 LIMIT 1', [req.params.categoryId, req.workspace.id]);
    const sql = inUse.rowCount
      ? 'UPDATE categories SET is_active = false WHERE id = $1 AND workspace_id = $2 RETURNING id'
      : 'DELETE FROM categories WHERE id = $1 AND workspace_id = $2 RETURNING id';
    const { rowCount } = await query(sql, [req.params.categoryId, req.workspace.id]);
    if (!rowCount) throw notFound('Category not found');
    ok(res, { removed: true, deactivated: inUse.rowCount > 0 });
  }));
