"""Public pricing, checkout and the signed-in customer's subscription (modules/billing/routes.js)."""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel

from app.core.errors import AppError, forbidden
from app.database.session import pool
from app.middleware.auth import AuthCtx, require_auth
from app.middleware.rate_limit import sensitive_limiter
from app.schemas.billing import (CreateOrderBody, Proof, RegRef, RequoteBody, UserCheckoutBody, VerifyBody)
from app.schemas.billing import Country
from app.services import payments_service as pay
from app.services import subscriptions_service as subs
from app.services import trial_service
from app.services.pricing import market_list, pricing_for
from app.services.registration import load_registration, requote
from app.utils.http import created, ok
from app.utils.pagination import PageQ
from app.utils.validation import query_params

# ------------------------------------------------------------------ public pricing (mounted at /public)
pricing_router = APIRouter(prefix="/public", tags=["pricing"])


class CountryQ(BaseModel):
    country: Optional[Country] = None


@pricing_router.get("/pricing")
def pricing(q: CountryQ = Depends(query_params(CountryQ))):
    """Published plans with the price for one country. The browser never sends a price; it asks for one."""
    res = ok(pricing_for(pool, q.country))
    res.headers["Cache-Control"] = "no-cache"
    return res


@pricing_router.get("/plans")
def plans():
    p = pricing_for(pool, None)
    return ok([{k: v for k, v in plan.items() if k != "prices"} for plan in p["plans"]])


@pricing_router.get("/markets")
def markets():
    return ok(market_list(pool))


# ------------------------------------------------------------------ checkout (public: the resume token is the credential)
checkout_router = APIRouter(prefix="/payments", tags=["checkout"], dependencies=[Depends(sensitive_limiter)])


@checkout_router.post("/create-order")
def create_order(body: CreateOrderBody):
    return created(pay.create_registration_order(body.registrationId, body.resumeToken, body.expectedTotalMinor, body.expectedCurrency))


@checkout_router.post("/requote")
def requote_route(body: RequoteBody):
    return ok(requote(body.model_dump()))


@checkout_router.post("/verify")
def verify(body: VerifyBody):
    def authorise(tx):
        if not tx["registration_id"] or tx["registration_id"] != body.registrationId:
            raise forbidden("This payment does not belong to this registration")
        load_registration(pool, body.registrationId, body.resumeToken)  # proves this browser started the registration

    return ok(pay.verify_checkout(order_id=body.razorpay_order_id, payment_id=body.razorpay_payment_id,
                                  signature=body.razorpay_signature, authorise=authorise))


@checkout_router.post("/status")
def status(body: RegRef):
    return ok(pay.registration_status(body.registrationId, body.resumeToken))


@checkout_router.get("/me")
def my_payments(q: PageQ = Depends(query_params(PageQ)), auth: AuthCtx = Depends(require_auth)):
    items, meta = subs.my_payments(auth.user.id, q.page, q.pageSize)
    return ok(items, meta)


# ------------------------------------------------------------------ the signed-in customer
subscription_router = APIRouter(prefix="/subscriptions", tags=["subscriptions"], dependencies=[Depends(require_auth)])


@subscription_router.get("/me")
def get_mine(auth: AuthCtx = Depends(require_auth)):
    return ok(subs.get_mine(auth.user.id))


@subscription_router.get("/me/history")
def history(q: PageQ = Depends(query_params(PageQ)), auth: AuthCtx = Depends(require_auth)):
    items, meta = subs.history(auth.user.id, q.page, q.pageSize)
    return ok(items, meta)


@subscription_router.post("/me/checkout", dependencies=[Depends(sensitive_limiter)])
def checkout(body: UserCheckoutBody, auth: AuthCtx = Depends(require_auth)):
    """Renew, upgrade or downgrade: a new quote and order for this customer."""
    return created(pay.create_user_order(auth.user, body.planCode, body.interval, body.countryCode, body.expectedTotalMinor, body.expectedCurrency))


@subscription_router.post("/me/verify", dependencies=[Depends(sensitive_limiter)])
def verify_mine(body: Proof, auth: AuthCtx = Depends(require_auth)):
    def authorise(tx):
        if tx["user_id"] != auth.user.id:
            raise AppError(404, "NOT_FOUND", "Payment not found")

    return ok(pay.verify_checkout(order_id=body.razorpay_order_id, payment_id=body.razorpay_payment_id,
                                  signature=body.razorpay_signature, authorise=authorise))


@subscription_router.post("/me/notices/read")
def read_notices(auth: AuthCtx = Depends(require_auth)):
    """Dismisses the in-app trial notices (reminders and the upgrade confirmation)."""
    trial_service.mark_notices_read(auth.user.id)
    return ok({"done": True})


@subscription_router.post("/me/cancel", dependencies=[Depends(sensitive_limiter)])
def cancel(auth: AuthCtx = Depends(require_auth)):
    subs.cancel(auth.user.id)
    return ok(subs.get_mine(auth.user.id))


@subscription_router.post("/me/resume", dependencies=[Depends(sensitive_limiter)])
def resume(auth: AuthCtx = Depends(require_auth)):
    subs.resume(auth.user.id)
    return ok(subs.get_mine(auth.user.id))
