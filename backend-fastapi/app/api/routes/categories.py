from fastapi import APIRouter, Depends, Request

from app.core.errors import conflict, not_found
from app.database.session import pool, query
from app.middleware.auth import AuthCtx, require_auth
from app.middleware.rate_limit import client_ip
from app.middleware.workspace import WorkspaceCtx, workspace_access
from app.schemas.renewals import CategoryBody, CategoryPatch
from app.services.audit import audit
from app.services.entitlements import assert_within_limit, usage
from app.utils.http import created, ok
from app.utils.pagination import OptionalPageQ, like_pattern, page_rows
from app.utils.validation import UuidPath, query_params

router = APIRouter(prefix="/workspaces/{workspaceId}/categories", tags=["categories"], dependencies=[Depends(require_auth)])


def _dto(r) -> dict:
    return {"id": r["id"], "number": r.get("display_no") or r["seq_no"], "name": r["name"], "color": r["color"],
            "isSystem": r["workspace_id"] is None, "isActive": r["is_active"]}


@router.get("")
def list_categories(workspaceId: UuidPath, q: OptionalPageQ = Depends(query_params(OptionalPageQ)),
                    ws: WorkspaceCtx = Depends(workspace_access("renewal.read"))):
    params = [ws.id]
    search = ""
    if q.q:
        params.append(like_pattern(q.q))
        search = " AND name ILIKE $2"
    # numbered before the search so a category keeps its number while you filter
    base = f"""FROM (SELECT c.*, row_number() OVER (ORDER BY c.workspace_id IS NULL DESC, c.seq_no) AS display_no
                   FROM categories c WHERE (c.workspace_id = $1 OR c.workspace_id IS NULL) AND c.is_active) x WHERE true{search}"""
    if not q.page:
        rows = query(f"SELECT * {base} ORDER BY workspace_id IS NULL DESC, name", params).rows
        return ok([_dto(r) for r in rows])
    rows, meta = page_rows(f"SELECT *, COUNT(*) OVER() AS total {base} ORDER BY display_no", params, q.page, q.pageSize)
    return ok([_dto(r) for r in rows], meta)


@router.post("")
def create_category(workspaceId: UuidPath, request: Request, body: CategoryBody, auth: AuthCtx = Depends(require_auth),
                    ws: WorkspaceCtx = Depends(workspace_access("categories.manage"))):
    assert_within_limit(ws.entitlements, "maxCustomCategories", usage.custom_categories(pool, ws.id))
    if query("SELECT 1 FROM categories WHERE lower(name) = lower($2) AND (workspace_id = $1 OR workspace_id IS NULL)", [ws.id, body.name]).rowcount:
        raise conflict("A category with this name already exists")
    rows = query("INSERT INTO categories(workspace_id, name, color) VALUES ($1,$2,$3) RETURNING *", [ws.id, body.name, body.color]).rows
    audit(None, workspace_id=ws.id, actor_id=auth.user.id, action="category.created", entity_type="category", entity_id=rows[0]["id"], ip=client_ip(request))
    return created(_dto(rows[0]))


# system categories (workspace_id NULL) can never be modified here
@router.patch("/{categoryId}")
def update_category(workspaceId: UuidPath, categoryId: UuidPath, body: CategoryPatch,
                    ws: WorkspaceCtx = Depends(workspace_access("categories.manage"))):
    rows = query(
        """UPDATE categories SET name = COALESCE($3, name), color = CASE WHEN $5 THEN $4 ELSE color END
        WHERE id = $1 AND workspace_id = $2 RETURNING *""",
        [categoryId, ws.id, body.name, body.color, "color" in body.model_fields_set]).rows
    if not rows:
        raise not_found("Category not found")
    return ok(_dto(rows[0]))


@router.delete("/{categoryId}")
def delete_category(workspaceId: UuidPath, categoryId: UuidPath, ws: WorkspaceCtx = Depends(workspace_access("categories.manage"))):
    in_use = query("SELECT 1 FROM renewals WHERE category_id = $1 AND workspace_id = $2 LIMIT 1", [categoryId, ws.id])
    sql = ("UPDATE categories SET is_active = false WHERE id = $1 AND workspace_id = $2 RETURNING id" if in_use.rowcount
           else "DELETE FROM categories WHERE id = $1 AND workspace_id = $2 RETURNING id")
    if not query(sql, [categoryId, ws.id]).rowcount:
        raise not_found("Category not found")
    return ok({"removed": True, "deactivated": in_use.rowcount > 0})
