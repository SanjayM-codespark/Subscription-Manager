"""The how-to-begin steps shown on the in-app Getting started page (editable by platform admins)."""
from fastapi import APIRouter, Depends

from app.middleware.auth import require_auth
from app.services.onboarding import get_content
from app.utils.http import ok

router = APIRouter(prefix="/onboarding", tags=["onboarding"], dependencies=[Depends(require_auth)])


@router.get("")
def steps():
    return ok(get_content()["steps"])
