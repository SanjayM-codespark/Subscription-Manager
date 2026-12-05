"""Documents of clients and subscriptions (company workspaces). Files are sent as the raw request body."""
from __future__ import annotations

from urllib.parse import quote

from fastapi import APIRouter, Depends, Request, Response
from starlette.concurrency import run_in_threadpool

from app.core.errors import AppError
from app.database.session import pool
from app.middleware.auth import AuthCtx, require_auth
from app.middleware.workspace import WorkspaceCtx
from app.schemas import client_documents as S
from app.services import client_document_service as svc
from app.services.clients_common import client_access
from app.utils.http import created, ok
from app.utils.validation import UuidPath, query_params

router = APIRouter(prefix="/workspaces/{workspaceId}/client-documents", tags=["documents"], dependencies=[Depends(require_auth)])

READ = client_access("clients.read")
WRITE = client_access("clients.write")
DELETE = client_access("invoices.manage")   # owner and admin only (scope 4.7.6: delete by admin only)


async def _file(request: Request) -> bytes:
    """The uploaded bytes, refused as soon as they pass the limit."""
    too_big = AppError(413, "PAYLOAD_TOO_LARGE", "The file must be 20 MB or smaller")
    if int(request.headers.get("content-length") or 0) > svc.MAX_BYTES:
        raise too_big
    data = bytearray()
    async for chunk in request.stream():
        data.extend(chunk)
        if len(data) > svc.MAX_BYTES:
            raise too_big
    return bytes(data)


@router.get("")
def list_documents(workspaceId: UuidPath, q: S.ListQ = Depends(query_params(S.ListQ)), ws: WorkspaceCtx = Depends(READ)):
    return ok(svc.list_documents(ws, client_id=q.clientId, subscription_id=q.subscriptionId))


@router.post("")
async def upload(workspaceId: UuidPath, request: Request, q: S.UploadQ = Depends(query_params(S.UploadQ)),
                 auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    data = await _file(request)
    return created(await run_in_threadpool(svc.create, ws, auth.user, q.model_dump(), data))


@router.get("/checklist/{subscriptionId}")
def checklist(workspaceId: UuidPath, subscriptionId: UuidPath, ws: WorkspaceCtx = Depends(READ)):
    return ok(svc.checklist(ws, subscriptionId))


@router.post("/email")
def email(workspaceId: UuidPath, body: S.EmailBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return ok(svc.queue_email(ws, auth.user, body.model_dump()))


@router.get("/{documentId}")
def get_document(workspaceId: UuidPath, documentId: UuidPath, ws: WorkspaceCtx = Depends(READ)):
    return ok(svc.get_one(ws, documentId))


@router.put("/{documentId}")
def update(workspaceId: UuidPath, documentId: UuidPath, body: S.UpdateBody, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    return ok(svc.update(ws, auth.user, documentId, body.model_dump()))


@router.put("/{documentId}/file")
async def replace(workspaceId: UuidPath, documentId: UuidPath, request: Request, q: S.ReplaceQ = Depends(query_params(S.ReplaceQ)),
                  auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(WRITE)):
    data = await _file(request)
    return ok(await run_in_threadpool(svc.replace, ws, auth.user, documentId, q.fileName, data))


@router.get("/{documentId}/file")
def download(workspaceId: UuidPath, documentId: UuidPath, q: S.FileQ = Depends(query_params(S.FileQ)), ws: WorkspaceCtx = Depends(READ)):
    data, mime, name = svc.read_file(pool, ws.id, documentId, q.version)
    # only types a browser can safely show are ever opened in the page
    disposition = q.disposition if mime in ("application/pdf", "image/png", "image/jpeg") else "attachment"
    ascii_name = name.encode("ascii", "ignore").decode() or "document"
    return Response(content=data, media_type=mime, headers={
        "Cache-Control": "private, no-store",
        "Content-Disposition": f"{disposition}; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name)}"})


@router.delete("/{documentId}")
def delete(workspaceId: UuidPath, documentId: UuidPath, auth: AuthCtx = Depends(require_auth), ws: WorkspaceCtx = Depends(DELETE)):
    svc.remove(ws, auth.user, documentId)
    return ok({"deleted": True})
