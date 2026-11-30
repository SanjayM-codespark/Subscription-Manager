"""Unauthenticated, read-only content for the public site."""
from typing import Literal

from fastapi import APIRouter, Path

from app.core.errors import not_found
from app.database.session import query
from app.utils.http import ok

router = APIRouter(prefix="/public", tags=["public"])


def legal_dto(r) -> dict:
    return {"slug": r["slug"], "title": r["title"], "body": r["body"], "updatedAt": r["updated_at"]}


@router.get("/email-logo")
def email_logo():
    """The logo in the header of our emails. Public on purpose: a mail client must be able to load it without signing in."""
    from fastapi import Response
    from app.services import email_logo as logo
    found = logo.load()
    if not found:
        raise not_found("No logo")
    data, content_type = found
    # the address carries ?v=<hash>, so a new upload gets a new address and this one can be cached for a long time
    return Response(content=data, media_type=content_type, headers={"Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff"})


@router.get("/legal/{slug}")
def legal(slug: Literal["privacy", "terms"] = Path(...)):
    rows = query("SELECT slug, title, body, updated_at FROM legal_pages WHERE slug = $1", [slug]).rows
    if not rows:
        raise not_found("Page not found")
    res = ok(legal_dto(rows[0]))
    res.headers["Cache-Control"] = "no-cache"
    return res
