"""Platform admin: billing configuration and reporting (modules/billing/admin.js, razorpay-config.js).

Mounted inside the operator area (/platform-admin/billing and /platform-admin/config/razorpay).
"""
from __future__ import annotations

from datetime import datetime, timezone

from typing import Annotated

from fastapi import APIRouter, Depends, Path, Request
from starlette.responses import Response

from app.core.errors import AppError, bad_request, conflict, not_found
from app.database.session import pool, query, with_tx
from app.middleware.auth import OperatorCtx, require_operator
from app.middleware.rate_limit import client_ip
from app.schemas import platform as S
from app.services import email_logo, runtime_settings as rs
from app.services.audit import audit
from app.services.entitlements import (DEFAULT_BILLING_SETTINGS, FEATURES, LIMITS, SUBSCRIPTION_SQL, access_for,
                                       billing_settings, normalize_features, normalize_limits, plan_highlights)
from app.services.razorpay_service import (credentials, encrypt_secret, encryption_available, get_provider,
                                           invalidate_credentials, mode_of, stored_settings)
from app.services.report_service import to_csv
from app.services import trial_service
from app.services.subscriptions_service import subscription_dto, transaction_dto
from app.utils.countries import COUNTRIES, country_by_code
from app.utils.http import created, iso, ok
from app.utils.money import exponent_of, minor_to_decimal
from app.utils.num import num as _num
from app.utils.pagination import like_pattern, order_by, page_rows
from app.utils.validation import UuidPath, query_params

CodePath = Annotated[str, Path(pattern=r"^[A-Za-z]{2}$")]
router = APIRouter(prefix="/billing", tags=["platform-billing"])
razorpay_router = APIRouter(prefix="/config/razorpay", tags=["platform-config"])
app_config_router = APIRouter(prefix="/config/app", tags=["platform-config"])


def _exp(c):
    e = exponent_of(c)
    return 2 if e is None else e


def _n(v):
    return None if v is None else int(v)


def _act(op: OperatorCtx, request: Request, action, entity, id_, metadata=None) -> dict:
    return dict(actor_operator_id=op.operator.id, action=action, entity_type=entity, entity_id=id_, metadata=metadata, ip=client_ip(request))


# ------------------------------------------------------------------ overview
@router.get("/overview")
def overview():
    by_status = query("SELECT status, billing_model, count(*) AS n FROM subscriptions GROUP BY 1, 2")
    by_plan = query("""SELECT p.name, count(*) FILTER (WHERE s.billing_model = 'fixed_term' AND s.status IN ('active','cancelled','past_due')) AS paying, count(s.id) AS total
             FROM subscription_plans p LEFT JOIN subscriptions s ON s.plan_id = p.id GROUP BY p.id ORDER BY p.sort_order""")
    regs = query("SELECT status, count(*) AS n FROM pending_registrations GROUP BY 1")
    money = query("""SELECT currency_code AS currency,
                  COALESCE(SUM(total_minor) FILTER (WHERE status IN ('paid','partially_refunded','refunded') AND paid_at > now() - interval '30 days'), 0) AS gross30,
                  COALESCE(SUM(total_minor) FILTER (WHERE status IN ('paid','partially_refunded','refunded')), 0) AS gross,
                  COALESCE(SUM(refunded_minor), 0) AS refunded,
                  count(*) FILTER (WHERE status = 'failed' AND created_at > now() - interval '30 days') AS failed30
             FROM subscription_transactions GROUP BY 1 ORDER BY 1""")
    hooks = query("SELECT count(*) FILTER (WHERE status = 'failed') AS failed, count(*) AS total FROM payment_webhook_events WHERE received_at > now() - interval '7 days'")
    creds = credentials()
    return ok({
        "subscriptions": [{"status": r["status"], "billingModel": r["billing_model"], "count": int(r["n"])} for r in by_status.rows],
        "plans": [{"name": r["name"], "paying": int(r["paying"]), "total": int(r["total"])} for r in by_plan.rows],
        "registrations": {r["status"]: int(r["n"]) for r in regs.rows},
        "revenue": [{"currency": r["currency"], "exponent": _exp(r["currency"]), "gross30Minor": int(r["gross30"]), "grossMinor": int(r["gross"]),
                     "refundedMinor": int(r["refunded"]), "netMinor": int(r["gross"]) - int(r["refunded"]), "failed30": int(r["failed30"])} for r in money.rows],
        "webhooks7d": {"total": int(hooks.rows[0]["total"]), "failed": int(hooks.rows[0]["failed"])},
        "provider": {"razorpayConfigured": bool(creds["keyId"] and creds["keySecret"]), "webhookConfigured": bool(creds["webhookSecret"]),
                     "mode": mode_of(creds["keyId"]), "keySource": creds["source"], "billingModel": "fixed_term"},
    })


# ------------------------------------------------------------------ plans
PLAN_SORTS = {"id": "p.seq_no", "name": "lower(p.name)", "order": "p.sort_order", "created": "p.created_at"}


def plan_row(p) -> dict:
    out = {
        "id": p["id"], "number": int(p["seq_no"]), "code": p["code"], "name": p["name"], "description": p["description"], "audience": p["audience"],
        "limits": normalize_limits(p["limits"]), "features": normalize_features(p["features"]), "billingIntervals": p["billing_intervals"],
        "isPublished": p["is_published"], "isRecommended": p["is_recommended"], "sortOrder": p["sort_order"], "highlights": plan_highlights(p),
        "trialEnabled": p["trial_enabled"], "trialDays": int(p["trial_days"]), "trialDurationUnit": p["trial_duration_unit"], "trialCountries": p["trial_countries"],
    }
    if p.get("prices") is not None:
        out["prices"] = int(p["prices"])
    if p.get("subscribers") is not None:
        out["subscribers"] = int(p["subscribers"])
    out["updatedAt"] = p["updated_at"]
    out["createdAt"] = p["created_at"]
    return out


def _price_rows_for(db, plan_ids: list) -> dict:
    """The plan's active prices grouped one row per country, the shape the admin form edits."""
    if not plan_ids:
        return {}
    rows = db.query(
        """SELECT x.plan_id, x.country_code, x.currency_code, x.billing_interval, x.amount_minor, x.tax_inclusive, m.name AS country_name
       FROM plan_prices x JOIN billing_markets m ON m.country_code = x.country_code
      WHERE x.is_active AND x.plan_id = ANY($1::uuid[]) ORDER BY m.sort_order, m.name""", [plan_ids]).rows
    out: dict = {i: {} for i in plan_ids}
    for r in rows:
        by_country = out[r["plan_id"]]
        row = by_country.get(r["country_code"]) or {"countryCode": r["country_code"], "countryName": r["country_name"], "currency": r["currency_code"],
                                                   "exponent": _exp(r["currency_code"]), "monthMinor": None, "yearMinor": None, "taxInclusive": r["tax_inclusive"]}
        row["monthMinor" if r["billing_interval"] == "month" else "yearMinor"] = int(r["amount_minor"])
        by_country[r["country_code"]] = row
    return {i: list(m.values()) for i, m in out.items()}


def _sync_prices(db, op, request, plan, rows: list) -> None:
    """Makes the plan's active prices match the rows in the form; removed prices are deactivated, never deleted."""
    seen = set()
    for r in rows:
        if r["countryCode"] in seen:
            raise bad_request(f"{r['countryCode']} is listed twice")
        seen.add(r["countryCode"])
        if not country_by_code(r["countryCode"]):
            raise bad_request(f"{r['countryCode']} is not a supported country")
    keep: list[str] = []
    for r in rows:
        known = country_by_code(r["countryCode"])
        mrows = db.query("SELECT * FROM billing_markets WHERE country_code = $1", [r["countryCode"]]).rows
        market = mrows[0] if mrows else None
        if not market:
            market = db.query(
                "INSERT INTO billing_markets(country_code, name, currency_code, calling_code, is_active, is_default, sort_order) VALUES ($1,$2,$3,$4,true,false,100) RETURNING *",
                [known["code"], known["name"], known["currency"], known["calling"]]).rows[0]
        elif not market["is_active"]:
            db.query("UPDATE billing_markets SET is_active = true WHERE country_code = $1", [r["countryCode"]])
        for interval in ("month", "year"):
            amount = r["monthMinor"] if interval == "month" else r["yearMinor"]
            arows = db.query("SELECT * FROM plan_prices WHERE plan_id = $1 AND country_code = $2 AND billing_interval = $3 AND is_active FOR UPDATE",
                             [plan["id"], r["countryCode"], interval]).rows
            active = arows[0] if arows else None
            if amount is None or interval not in plan["billing_intervals"]:
                if active:
                    db.query("UPDATE plan_prices SET is_active = false, updated_by = $2 WHERE id = $1", [active["id"], op.operator.id])
                continue
            keep.append(f"{r['countryCode']}:{interval}")
            if not active:
                p = db.query(
                    "INSERT INTO plan_prices(plan_id, country_code, currency_code, billing_interval, amount_minor, tax_inclusive, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id",
                    [plan["id"], r["countryCode"], market["currency_code"], interval, amount, r["taxInclusive"], op.operator.id]).rows[0]
                audit(db, **_act(op, request, "platform.price_created", "plan_price", p["id"],
                                 {"plan": plan["code"], "country": r["countryCode"], "interval": interval, "amountMinor": amount, "currency": market["currency_code"]}))
            elif int(active["amount_minor"]) != amount or active["tax_inclusive"] != r["taxInclusive"]:
                db.query("UPDATE plan_prices SET amount_minor = $2, tax_inclusive = $3, updated_by = $4 WHERE id = $1", [active["id"], amount, r["taxInclusive"], op.operator.id])
                audit(db, **_act(op, request, "platform.price_updated", "plan_price", active["id"],
                                 {"before": {"amountMinor": int(active["amount_minor"]), "taxInclusive": active["tax_inclusive"]},
                                  "after": {"amountMinor": amount, "taxInclusive": r["taxInclusive"]}}))
    # countries taken out of the form lose their active prices
    for a in db.query("SELECT id, country_code, billing_interval FROM plan_prices WHERE plan_id = $1 AND is_active", [plan["id"]]).rows:
        if f"{a['country_code']}:{a['billing_interval']}" not in keep:
            db.query("UPDATE plan_prices SET is_active = false, updated_by = $2 WHERE id = $1", [a["id"], op.operator.id])


def _with_prices(db, plan) -> dict:
    return {**plan_row(plan), "priceRows": _price_rows_for(db, [plan["id"]]).get(plan["id"])}


def _clean_limits(l: dict) -> dict:
    return {k: v for k, v in l.items() if v is not None}


@router.get("/plans")
def list_plans(q: S.PlansQ = Depends(query_params(S.PlansQ))):
    params: list = []
    where = ""
    if q.q:
        params.append(like_pattern(q.q))
        where = "WHERE (p.name ILIKE $1 OR p.code ILIKE $1)"
    rows, meta = page_rows(
        f"""SELECT p.*, (SELECT count(*) FROM plan_prices x WHERE x.plan_id = p.id AND x.is_active) AS prices, (SELECT count(*) FROM subscriptions s WHERE s.plan_id = p.id) AS subscribers, COUNT(*) OVER() AS total
         FROM subscription_plans p {where} {order_by(PLAN_SORTS, q.sort, q.order, {'key': 'order', 'order': 'asc'}, 'p.id')}""", params, q.page, q.pageSize)
    priced = _price_rows_for(pool, [r["id"] for r in rows])
    return ok([{**plan_row(r), "priceRows": priced.get(r["id"])} for r in rows], meta)


@router.get("/countries")
def countries():
    """The countries the price rows can use, each with its currency."""
    return ok([{"code": c["code"], "name": c["name"], "currency": c["currency"], "exponent": _exp(c["currency"])} for c in COUNTRIES])


@router.get("/catalog")
def catalog():
    return ok({"limits": [{"key": k, "label": d["label"]} for k, d in LIMITS.items()],
               "features": [{"key": k, "label": d["label"]} for k, d in FEATURES.items()]})


@router.get("/plans/{id}")
def get_plan(id: UuidPath):
    rows = query("SELECT * FROM subscription_plans WHERE id = $1", [id]).rows
    if not rows:
        raise not_found("Plan not found")
    return ok(_with_prices(pool, rows[0]))


def _only_one_recommended(db, plan_id) -> None:
    db.query("UPDATE subscription_plans SET is_recommended = false WHERE id <> $1 AND is_recommended", [plan_id])


@router.post("/plans")
def create_plan(request: Request, body: S.PlanCreate, op: OperatorCtx = Depends(require_operator)):
    def run(db):
        if db.query("SELECT 1 FROM subscription_plans WHERE code = $1", [body.code]).rowcount:
            raise conflict("A plan with this code already exists")
        p = db.query(
            """INSERT INTO subscription_plans(code, name, description, audience, limits, features, billing_intervals, is_published, is_recommended, sort_order,
                  trial_enabled, trial_days, trial_countries)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *""",
            [body.code, body.name, body.description, body.audience, _clean_limits(body.limits.model_dump()),
             normalize_features(body.features.model_dump()), list(dict.fromkeys(body.billingIntervals)), body.isPublished, body.isRecommended, body.sortOrder,
             body.trialEnabled, body.trialDays, list(dict.fromkeys(body.trialCountries)) if body.trialCountries else None]).rows[0]
        if body.isRecommended:
            _only_one_recommended(db, p["id"])
        if body.prices is not None:
            _sync_prices(db, op, request, p, [r.model_dump() for r in body.prices])
        audit(db, **_act(op, request, "platform.plan_created", "subscription_plan", p["id"], {"code": body.code}))
        return p
    plan = with_tx(run)
    return created(_with_prices(pool, plan))


@router.patch("/plans/{id}")
def update_plan(id: UuidPath, request: Request, body: S.PlanPatch, op: OperatorCtx = Depends(require_operator)):
    sent = body.model_dump(exclude_unset=True)

    def run(db):
        rows = db.query("SELECT * FROM subscription_plans WHERE id = $1 FOR UPDATE", [id]).rows
        if not rows:
            raise not_found("Plan not found")
        cur = rows[0]
        # unpublishing never touches people who already pay: they keep the plan, new buyers just cannot choose it
        def pick(k, d):
            return sent[k] if sent.get(k) is not None else d
        limits = _clean_limits(body.limits.model_dump()) if body.limits is not None else cur["limits"]
        features = normalize_features({**(cur["features"] or {}), **{k: v for k, v in body.features.model_dump().items() if v is not None}}) if body.features is not None else cur["features"]
        p = db.query(
            """UPDATE subscription_plans SET name = $2, description = $3, audience = $4, limits = $5, features = $6, billing_intervals = $7, is_published = $8, is_recommended = $9, sort_order = $10,
                  trial_enabled = $11, trial_days = $12, trial_countries = $13
          WHERE id = $1 RETURNING *""",
            [cur["id"], pick("name", cur["name"]), pick("description", cur["description"]), pick("audience", cur["audience"]), limits, features,
             list(dict.fromkeys(body.billingIntervals)) if body.billingIntervals else cur["billing_intervals"],
             pick("isPublished", cur["is_published"]), pick("isRecommended", cur["is_recommended"]), pick("sortOrder", cur["sort_order"]),
             pick("trialEnabled", cur["trial_enabled"]), pick("trialDays", cur["trial_days"]),
             (list(dict.fromkeys(body.trialCountries)) if body.trialCountries else None) if "trialCountries" in sent else cur["trial_countries"]]).rows[0]
        if p["is_recommended"]:
            _only_one_recommended(db, p["id"])
        # a billing period switched off on the plan also switches off its prices; an explicit price list is applied as given
        if body.prices is not None:
            _sync_prices(db, op, request, p, [r.model_dump() for r in body.prices])
        elif body.billingIntervals:
            db.query("UPDATE plan_prices SET is_active = false WHERE plan_id = $1 AND is_active AND NOT (billing_interval = ANY($2::text[]))", [p["id"], p["billing_intervals"]])
        audit(db, **_act(op, request, "platform.plan_updated", "subscription_plan", p["id"],
                         {"changed": list(sent.keys()),
                          "before": {"limits": cur["limits"], "features": cur["features"], "published": cur["is_published"],
                                     "trial": {"enabled": cur["trial_enabled"], "days": cur["trial_days"], "countries": cur["trial_countries"]}},
                          "after": {"limits": p["limits"], "features": p["features"], "published": p["is_published"],
                                    "trial": {"enabled": p["trial_enabled"], "days": p["trial_days"], "countries": p["trial_countries"]}}}))
        return p
    plan = with_tx(run)
    return ok(_with_prices(pool, plan))


@router.delete("/plans/{id}")
def delete_plan(id: UuidPath, request: Request, op: OperatorCtx = Depends(require_operator)):
    def run(db):
        used = db.query("""SELECT (SELECT count(*) FROM plan_prices WHERE plan_id = $1) + (SELECT count(*) FROM subscriptions WHERE plan_id = $1) + (SELECT count(*) FROM subscription_transactions WHERE plan_id = $1) + (SELECT count(*) FROM pending_registrations WHERE plan_id = $1) AS n""", [id])
        if int(used.rows[0]["n"]) > 0:
            raise conflict("This plan has prices, subscribers or payments. Unpublish it instead of deleting it.")
        r = db.query("DELETE FROM subscription_plans WHERE id = $1 RETURNING code", [id]).rows
        if not r:
            raise not_found("Plan not found")
        audit(db, **_act(op, request, "platform.plan_deleted", "subscription_plan", id, {"code": r[0]["code"]}))
    with_tx(run)
    return ok({"deleted": True})


# ------------------------------------------------------------------ markets (countries)
def market_row(m) -> dict:
    out = {
        "countryCode": m["country_code"], "name": m["name"], "currency": m["currency_code"], "exponent": _exp(m["currency_code"]),
        "callingCode": m["calling_code"], "taxLabel": m["tax_label"], "taxRatePercent": None if m["tax_rate_percent"] is None else _num(m["tax_rate_percent"]),
        "taxNote": m["tax_note"], "isActive": m["is_active"], "isDefault": m["is_default"], "sortOrder": m["sort_order"],
    }
    if m.get("prices") is not None:
        out["prices"] = int(m["prices"])
    out["updatedAt"] = m["updated_at"]
    return out


MARKET_SORTS = {"country": "m.country_code", "name": "lower(m.name)", "currency": "m.currency_code", "order": "m.sort_order", "updated": "m.updated_at"}


@router.get("/markets")
def list_markets(q: S.MarketsQ = Depends(query_params(S.MarketsQ))):
    params: list = []
    w: list[str] = []
    if q.q:
        params.append(like_pattern(q.q))
        w.append(f"(m.name ILIKE ${len(params)} OR m.country_code ILIKE ${len(params)} OR m.currency_code ILIKE ${len(params)})")
    if q.active:
        params.append(q.active == "true")
        w.append(f"m.is_active = ${len(params)}")
    rows, meta = page_rows(
        f"""SELECT m.*, row_number() OVER (ORDER BY m.sort_order, m.name) AS display_no, (SELECT count(*) FROM plan_prices x WHERE x.country_code = m.country_code AND x.is_active) AS prices, COUNT(*) OVER() AS total
         FROM billing_markets m {'WHERE ' + ' AND '.join(w) if w else ''} {order_by(MARKET_SORTS, q.sort, q.order, {'key': 'order', 'order': 'asc'}, 'm.country_code')}""",
        params, q.page, q.pageSize)
    return ok([{**market_row(m), "number": int(m["display_no"])} for m in rows], meta)


@router.post("/markets")
def create_market(request: Request, body: S.MarketCreate, op: OperatorCtx = Depends(require_operator)):
    def run(db):
        if db.query("SELECT 1 FROM billing_markets WHERE country_code = $1", [body.countryCode]).rowcount:
            raise conflict("This country is already configured")
        if body.isDefault and not body.isActive:
            raise bad_request("The default market must be active")
        if body.isDefault:
            db.query("UPDATE billing_markets SET is_default = false WHERE is_default")
        r = db.query(
            "INSERT INTO billing_markets(country_code, name, currency_code, calling_code, tax_label, tax_rate_percent, tax_note, is_active, is_default, sort_order) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *",
            [body.countryCode, body.name, body.currencyCode, body.callingCode, body.taxLabel, body.taxRatePercent, body.taxNote, body.isActive, body.isDefault, body.sortOrder]).rows[0]
        audit(db, **_act(op, request, "platform.market_created", "billing_market", body.countryCode, {"currency": body.currencyCode}))
        return r
    return created(market_row(with_tx(run)))


@router.patch("/markets/{code}")
def update_market(code: CodePath, request: Request, body: S.MarketPatch, op: OperatorCtx = Depends(require_operator)):
    code = code.upper()
    sent = body.model_dump(exclude_unset=True)

    def run(db):
        rows = db.query("SELECT * FROM billing_markets WHERE country_code = $1 FOR UPDATE", [code]).rows
        if not rows:
            raise not_found("Country not found")
        cur = rows[0]
        if body.currencyCode and body.currencyCode != cur["currency_code"] and db.query("SELECT 1 FROM plan_prices WHERE country_code = $1", [cur["country_code"]]).rowcount:
            raise conflict("This country already has prices in another currency. Add a new country entry or deactivate the old prices first.")
        is_active = body.isActive if body.isActive is not None else cur["is_active"]
        is_default = body.isDefault if body.isDefault is not None else cur["is_default"]
        if is_default and not is_active:
            raise bad_request("The default market must be active")
        if cur["is_default"] and body.isDefault is False:
            raise bad_request("Choose another default market instead of removing the default")
        if is_default and not cur["is_default"]:
            db.query("UPDATE billing_markets SET is_default = false WHERE is_default")
        r = db.query(
            "UPDATE billing_markets SET name = $2, currency_code = $3, calling_code = $4, tax_label = $5, tax_rate_percent = $6, tax_note = $7, is_active = $8, is_default = $9, sort_order = $10 WHERE country_code = $1 RETURNING *",
            [cur["country_code"], body.name if body.name is not None else cur["name"], body.currencyCode or cur["currency_code"],
             sent["callingCode"] if "callingCode" in sent else cur["calling_code"], sent["taxLabel"] if "taxLabel" in sent else cur["tax_label"],
             sent["taxRatePercent"] if "taxRatePercent" in sent else cur["tax_rate_percent"], sent["taxNote"] if "taxNote" in sent else cur["tax_note"],
             is_active, is_default, body.sortOrder if body.sortOrder is not None else cur["sort_order"]]).rows[0]
        audit(db, **_act(op, request, "platform.market_updated", "billing_market", cur["country_code"], {"changed": list(sent.keys())}))
        return r
    return ok(market_row(with_tx(run)))


@router.delete("/markets/{code}")
def delete_market(code: CodePath, request: Request, op: OperatorCtx = Depends(require_operator)):
    code = code.upper()

    def run(db):
        rows = db.query("SELECT * FROM billing_markets WHERE country_code = $1 FOR UPDATE", [code]).rows
        if not rows:
            raise not_found("Country not found")
        cur = rows[0]
        if cur["is_default"]:
            raise conflict("The default market cannot be deleted")
        if db.query("SELECT 1 FROM plan_prices WHERE country_code = $1 LIMIT 1", [cur["country_code"]]).rowcount:
            raise conflict("This country has prices. Deactivate it instead of deleting it.")
        db.query("DELETE FROM billing_markets WHERE country_code = $1", [cur["country_code"]])
        audit(db, **_act(op, request, "platform.market_deleted", "billing_market", cur["country_code"], {}))
    with_tx(run)
    return ok({"deleted": True})


# ------------------------------------------------------------------ country prices
PRICE_SORTS = {"id": "x.seq_no", "plan": "lower(p.name)", "country": "x.country_code", "interval": "x.billing_interval", "amount": "x.amount_minor", "updated": "x.updated_at"}
PRICE_SELECT = "SELECT x.*, p.name AS plan_name, m.name AS country_name FROM plan_prices x JOIN subscription_plans p ON p.id = x.plan_id JOIN billing_markets m ON m.country_code = x.country_code"


def price_row(x) -> dict:
    return {"id": x["id"], "number": int(x["seq_no"]), "planId": x["plan_id"], "planName": x["plan_name"], "countryCode": x["country_code"],
            "countryName": x["country_name"], "currency": x["currency_code"], "exponent": _exp(x["currency_code"]), "interval": x["billing_interval"],
            "amountMinor": int(x["amount_minor"]), "taxInclusive": x["tax_inclusive"], "isActive": x["is_active"], "updatedAt": x["updated_at"], "createdAt": x["created_at"]}


@router.get("/prices")
def list_prices(q: S.PricesQ = Depends(query_params(S.PricesQ))):
    params: list = []
    w: list[str] = []

    def add(sql, v):
        params.append(v)
        w.append(sql.replace("?", f"${len(params)}"))

    if q.q:
        add("(p.name ILIKE ? OR m.name ILIKE ? OR x.currency_code ILIKE ?)", like_pattern(q.q))
    if q.planId:
        add("x.plan_id = ?", q.planId)
    if q.country:
        add("x.country_code = ?", q.country)
    if q.interval:
        add("x.billing_interval = ?", q.interval)
    if q.active:
        add("x.is_active = ?", q.active == "true")
    where = f"WHERE {' AND '.join(w)}" if w else ""
    rows, meta = page_rows(f"{PRICE_SELECT.replace('SELECT x.*,', 'SELECT x.*, COUNT(*) OVER() AS total,')} {where} {order_by(PRICE_SORTS, q.sort, q.order, {'key': 'updated', 'order': 'desc'}, 'x.id')}",
                           params, q.page, q.pageSize)
    return ok([price_row(r) for r in rows], meta)


@router.post("/prices")
def create_price(request: Request, body: S.PriceCreate, op: OperatorCtx = Depends(require_operator)):
    def run(db):
        prow = db.query("SELECT billing_intervals FROM subscription_plans WHERE id = $1", [body.planId]).rows
        if not prow:
            raise not_found("Plan not found")
        if body.interval not in prow[0]["billing_intervals"]:
            raise bad_request("This plan is not offered with that billing period. Enable it on the plan first.")
        m = db.query("SELECT currency_code FROM billing_markets WHERE country_code = $1", [body.countryCode]).rows
        if not m:
            raise not_found("Add the country first")
        if db.query("SELECT 1 FROM plan_prices WHERE plan_id = $1 AND country_code = $2 AND billing_interval = $3 AND is_active", [body.planId, body.countryCode, body.interval]).rowcount:
            raise conflict("There is already an active price for this plan, country and billing period. Edit it instead.")
        r = db.query("INSERT INTO plan_prices(plan_id, country_code, currency_code, billing_interval, amount_minor, tax_inclusive, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id",
                     [body.planId, body.countryCode, m[0]["currency_code"], body.interval, body.amountMinor, body.taxInclusive, op.operator.id]).rows[0]
        audit(db, **_act(op, request, "platform.price_created", "plan_price", r["id"],
                         {"plan": body.planId, "country": body.countryCode, "interval": body.interval, "amountMinor": body.amountMinor, "currency": m[0]["currency_code"]}))
        return r["id"]
    id_ = with_tx(run)
    return created(price_row(query(f"{PRICE_SELECT} WHERE x.id = $1", [id_]).rows[0]))


@router.patch("/prices/{id}")
def update_price(id: UuidPath, request: Request, body: S.PricePatch, op: OperatorCtx = Depends(require_operator)):
    sent = body.model_dump(exclude_unset=True)

    def run(db):
        rows = db.query("SELECT * FROM plan_prices WHERE id = $1 FOR UPDATE", [id]).rows
        if not rows:
            raise not_found("Price not found")
        cur = rows[0]
        if body.isActive is True and not cur["is_active"] and db.query(
                "SELECT 1 FROM plan_prices WHERE plan_id = $1 AND country_code = $2 AND billing_interval = $3 AND is_active AND id <> $4",
                [cur["plan_id"], cur["country_code"], cur["billing_interval"], cur["id"]]).rowcount:
            raise conflict("Another price is already active for this plan, country and billing period.")
        # completed transactions keep their own snapshot, so this only affects future quotes
        db.query("UPDATE plan_prices SET amount_minor = $2, tax_inclusive = $3, is_active = $4, updated_by = $5 WHERE id = $1",
                 [cur["id"], body.amountMinor if body.amountMinor is not None else cur["amount_minor"],
                  body.taxInclusive if body.taxInclusive is not None else cur["tax_inclusive"],
                  body.isActive if body.isActive is not None else cur["is_active"], op.operator.id])
        audit(db, **_act(op, request, "platform.price_updated", "plan_price", cur["id"],
                         {"before": {"amountMinor": int(cur["amount_minor"]), "taxInclusive": cur["tax_inclusive"], "isActive": cur["is_active"]}, "after": sent}))
    with_tx(run)
    return ok(price_row(query(f"{PRICE_SELECT} WHERE x.id = $1", [id]).rows[0]))


@router.delete("/prices/{id}")
def delete_price(id: UuidPath, request: Request, op: OperatorCtx = Depends(require_operator)):
    def run(db):
        used = db.query("SELECT (SELECT count(*) FROM subscription_transactions WHERE price_id = $1) + (SELECT count(*) FROM pending_registrations WHERE price_id = $1) AS n", [id])
        if int(used.rows[0]["n"]) > 0:
            raise conflict("This price has been quoted or paid. Deactivate it instead of deleting it.")
        if not db.query("DELETE FROM plan_prices WHERE id = $1 RETURNING id", [id]).rows:
            raise not_found("Price not found")
        audit(db, **_act(op, request, "platform.price_deleted", "plan_price", id, {}))
    with_tx(run)
    return ok({"deleted": True})


# ------------------------------------------------------------------ subscriptions
SUB_SORTS = {"id": "s.seq_no", "customer": "lower(u.email)", "plan": "lower(p.name)", "status": "s.status", "end": "s.current_period_end", "started": "s.started_at"}


@router.get("/subscriptions")
def list_subscriptions(q: S.SubsQ = Depends(query_params(S.SubsQ))):
    params: list = []
    w: list[str] = []

    def add(sql, v):
        params.append(v)
        w.append(sql.replace("?", f"${len(params)}"))

    if q.q:
        add("(u.email ILIKE ? OR u.full_name ILIKE ?)", like_pattern(q.q))
    if q.status:
        add("s.status = ?", q.status)
    if q.planId:
        add("s.plan_id = ?", q.planId)
    if q.country:
        add("s.country_code = ?", q.country)
    if q.model:
        add("s.billing_model = ?", q.model)
    rows, meta = page_rows(
        f"""SELECT s.*, u.email, u.full_name, p.name AS plan_name, COUNT(*) OVER() AS total FROM subscriptions s JOIN users u ON u.id = s.user_id JOIN subscription_plans p ON p.id = s.plan_id
        {'WHERE ' + ' AND '.join(w) if w else ''} {order_by(SUB_SORTS, q.sort, q.order, {'key': 'started', 'order': 'desc'}, 's.id')}""", params, q.page, q.pageSize)
    settings = billing_settings()
    return ok([{
        "id": s["id"], "number": int(s["seq_no"]), "userId": s["user_id"], "email": s["email"], "fullName": s["full_name"], "plan": s["plan_name"],
        "status": access_for(s, settings)["status"], "storedStatus": s["status"], "billingModel": s["billing_model"], "interval": s["billing_interval"],
        "country": s["country_code"], "currency": s["currency_code"], "exponent": _exp(s["currency_code"]) if s["currency_code"] else None,
        "totalMinor": _n(s["total_minor"]), "periodEnd": s["current_period_end"], "cancelAtPeriodEnd": s["cancel_at_period_end"], "startedAt": s["started_at"],
        "trialEndsAt": s["trial_ends_at"], "trialConvertedAt": s["trial_converted_at"],
    } for s in rows], meta)


@router.get("/subscriptions/{id}")
def get_subscription(id: UuidPath):
    rows = query(f"{SUBSCRIPTION_SQL} WHERE s.id = $1", [id]).rows
    if not rows:
        raise not_found("Subscription not found")
    s = rows[0]
    settings = billing_settings()
    user = query("SELECT id, seq_no, email, full_name, phone, status FROM users WHERE id = $1", [s["user_id"]]).rows[0]
    events = query(
        """SELECT e.id, e.type, e.from_status, e.to_status, e.period_start, e.period_end, e.created_at, p.name AS plan_name, e.transaction_id FROM subscription_events e LEFT JOIN subscription_plans p ON p.id = e.plan_id
      WHERE e.subscription_id = $1 ORDER BY e.created_at DESC, e.id LIMIT 200""", [s["id"]]).rows
    txs = query("SELECT t.*, row_number() OVER (ORDER BY t.created_at, t.id) AS display_no FROM subscription_transactions t WHERE t.user_id = $1 ORDER BY t.created_at DESC LIMIT 100", [s["user_id"]]).rows
    return ok({
        "subscription": subscription_dto(s, settings),
        "user": {"id": user["id"], "number": int(user["seq_no"]), "email": user["email"], "fullName": user["full_name"], "phone": user["phone"], "status": user["status"]},
        "events": [{"id": e["id"], "type": e["type"], "fromStatus": e["from_status"], "toStatus": e["to_status"], "plan": e["plan_name"], "periodStart": e["period_start"],
                    "periodEnd": e["period_end"], "transactionId": e["transaction_id"], "createdAt": e["created_at"]} for e in events],
        "transactions": [transaction_dto(t) for t in txs],
        "trial": trial_service.admin_detail(pool, s),
    })


# ------------------------------------------------------------------ free trials
TRIAL_SORTS = {"id": "s.seq_no", "customer": "lower(u.email)", "plan": "lower(tp.name)", "status": "s.status", "started": "s.trial_started_at",
               "ends": "s.trial_ends_at", "registered": "u.created_at"}


@router.get("/trials/summary")
def trials_summary():
    return ok(trial_service.admin_summary())


@router.get("/trials")
def list_trials(q: S.TrialsQ = Depends(query_params(S.TrialsQ))):
    params: list = []
    w = ["(s.billing_model = 'trial' OR s.trial_days_snapshot IS NOT NULL)"]

    def add(sql, v):
        params.append(v)
        w.append(sql.replace("?", f"${len(params)}"))

    if q.q:
        add("(u.email ILIKE ? OR u.full_name ILIKE ?)", like_pattern(q.q))
    if q.status == "converted":
        w.append("s.trial_converted_at IS NOT NULL")
    elif q.status:
        add("(s.billing_model = 'trial' AND s.status = ?)", q.status)
    if q.planId:
        add("s.trial_plan_id = ?", q.planId)
    if q.country:
        add("s.country_code = ?", q.country)
    if q.registeredFrom:
        add("u.created_at >= ?::date", q.registeredFrom)
    if q.registeredTo:
        add("u.created_at < (?::date + 1)", q.registeredTo)
    if q.expiresFrom:
        add("s.trial_ends_at >= ?::date", q.expiresFrom)
    if q.expiresTo:
        add("s.trial_ends_at < (?::date + 1)", q.expiresTo)
    rows, meta = page_rows(
        f"""SELECT s.*, u.email, u.full_name, u.created_at AS registered_at, tp.name AS trial_plan_name, cp.name AS plan_name, COUNT(*) OVER() AS total
         FROM subscriptions s JOIN users u ON u.id = s.user_id LEFT JOIN subscription_plans tp ON tp.id = s.trial_plan_id JOIN subscription_plans cp ON cp.id = s.plan_id
        WHERE {' AND '.join(w)} {order_by(TRIAL_SORTS, q.sort, q.order, {'key': 'registered', 'order': 'desc'}, 's.id')}""", params, q.page, q.pageSize)
    settings = billing_settings()
    items = []
    for s in rows:
        a = access_for(s, settings)
        items.append({
            "id": s["id"], "number": int(s["seq_no"]), "userId": s["user_id"], "email": s["email"], "fullName": s["full_name"],
            "trialPlan": s["trial_plan_name"], "currentPlan": s["plan_name"], "country": s["country_code"],
            "status": "converted" if s["trial_converted_at"] else a["status"], "storedStatus": s["status"], "onHold": bool(s["admin_hold"]),
            "trialDays": s["trial_days_snapshot"], "extendedDays": int(s["trial_extended_days"] or 0), "startedAt": s["trial_started_at"], "endsAt": s["trial_ends_at"],
            "remainingDays": trial_service.remaining_days(s["trial_ends_at"]) if s["billing_model"] == "trial" and a["mode"] == "full" else 0,
            "convertedAt": s["trial_converted_at"], "registeredAt": s["registered_at"],
        })
    return ok(items, meta)


@router.post("/subscriptions/{id}/trial/extend")
def extend_trial(id: UuidPath, request: Request, body: S.TrialExtendBody, op: OperatorCtx = Depends(require_operator)):
    return ok(trial_service.extend_trial(op.operator.id, id, body.days, body.reason, client_ip(request)))


@router.post("/subscriptions/{id}/trial/hold")
def hold_trial(id: UuidPath, request: Request, body: S.TrialHoldBody, op: OperatorCtx = Depends(require_operator)):
    return ok(trial_service.hold_trial(op.operator.id, id, body.action, body.reason, client_ip(request)))


@router.post("/subscriptions/{id}/trial/retry-notifications")
def retry_trial_notifications(id: UuidPath, request: Request, op: OperatorCtx = Depends(require_operator)):
    return ok({"retried": trial_service.retry_failed_notifications(op.operator.id, id, client_ip(request))})


# ------------------------------------------------------------------ transactions
TX_SORTS = {"id": "t.seq_no", "created": "t.created_at", "paid": "t.paid_at", "customer": "lower(t.customer_email)", "amount": "t.total_minor",
            "status": "t.status", "plan": "lower(t.plan_snapshot->>'name')"}


def _tx_where(f: S.TxFilters, skip_status: bool = False):
    """WHERE clause shared by the list, the totals and the CSV export; skip_status is for the per-status tab counts."""
    params: list = []
    w: list[str] = []

    def add(sql, v):
        params.append(v)
        w.append(sql.replace("?", f"${len(params)}"))

    if f.q:
        add("(t.customer_email ILIKE ? OR t.customer_name ILIKE ? OR t.provider_order_id ILIKE ? OR t.provider_payment_id ILIKE ? OR t.id::text ILIKE ?)", like_pattern(f.q))
    if f.status and not skip_status:
        add("t.status = ?", f.status)
    if f.planId:
        add("t.plan_id = ?", f.planId)
    if f.country:
        add("t.country_code = ?", f.country)
    if f.currency:
        add("t.currency_code = ?", f.currency)
    if f.userId:
        add("t.user_id = ?", f.userId)
    if f.type:
        add("t.type = ?", f.type)
    if f.from_:
        add("t.created_at >= ?::date", f.from_)
    if f.to:
        add("t.created_at < (?::date + 1)", f.to)
    return params, (f"WHERE {' AND '.join(w)}" if w else "")


def tx_row(t) -> dict:
    return {**transaction_dto(t), "userId": t["user_id"], "userName": t.get("user_name") or t["customer_name"], "email": t["customer_email"],
            "subscriptionId": t["subscription_id"], "registrationId": t["registration_id"], "provider": t["provider"], "orderId": t["provider_order_id"],
            "paymentId": t["provider_payment_id"], "providerSubscriptionId": t["provider_subscription_id"], "failureCode": t["failure_code"], "billingModel": t["billing_model"]}


@router.get("/transactions")
def list_transactions(q: S.TxQ = Depends(query_params(S.TxQ))):
    params, where = _tx_where(q)
    rows, meta = page_rows(
        f"SELECT t.*, u.full_name AS user_name, COUNT(*) OVER() AS total FROM subscription_transactions t LEFT JOIN users u ON u.id = t.user_id {where} {order_by(TX_SORTS, q.sort, q.order, {'key': 'created', 'order': 'desc'}, 't.id')}",
        params, q.page, q.pageSize)
    # money totals follow every filter and stay per currency; the tab counts ignore only the status filter
    money = query(
        f"""SELECT t.currency_code AS currency,
              count(*) FILTER (WHERE t.status IN ('paid','partially_refunded','refunded')) AS paid_count,
              COALESCE(SUM(t.total_minor) FILTER (WHERE t.status IN ('paid','partially_refunded','refunded')), 0) AS gross,
              COALESCE(SUM(t.refunded_minor), 0) AS refunded,
              COALESCE(SUM(t.tax_minor) FILTER (WHERE t.status IN ('paid','partially_refunded','refunded')), 0) AS tax
         FROM subscription_transactions t {where} GROUP BY 1 ORDER BY 1""", params)
    sp, sw = _tx_where(q, skip_status=True)
    counts = {r["status"]: int(r["n"]) for r in query(f"SELECT t.status, count(*) AS n FROM subscription_transactions t {sw} GROUP BY 1", sp).rows}
    counts["all"] = sum(counts.values())
    return ok([tx_row(t) for t in rows], {**meta, "counts": counts, "totals": [
        {"currency": r["currency"], "exponent": _exp(r["currency"]), "paidCount": int(r["paid_count"]), "grossMinor": int(r["gross"]),
         "refundedMinor": int(r["refunded"]), "netMinor": int(r["gross"]) - int(r["refunded"]), "taxMinor": int(r["tax"])} for r in money.rows]})


class _ExportQ(S.TxFilters):
    pass


@router.get("/transactions/export.csv")
def export_transactions(request: Request, q: _ExportQ = Depends(query_params(_ExportQ)), op: OperatorCtx = Depends(require_operator)):
    params, where = _tx_where(q)
    rows = query(f"SELECT t.*, u.full_name AS user_name FROM subscription_transactions t LEFT JOIN users u ON u.id = t.user_id {where} {order_by(TX_SORTS, q.sort, q.order, {'key': 'created', 'order': 'desc'}, 't.id')} LIMIT 10000", params).rows

    def d(t, minor):
        return minor_to_decimal(minor, t["currency_code"])

    audit(None, **_act(op, request, "platform.transactions_exported", "subscription_transaction", None, {"rows": len(rows)}))
    csv = to_csv({
        "columns": ["ID", "Transaction", "Created", "Paid", "Customer", "Email", "Plan", "Type", "Billing", "Country", "Currency", "Amount", "Tax", "Total charged", "Refunded", "Status", "Razorpay order", "Razorpay payment", "Failure"],
        "rows": [[int(t["seq_no"]), t["id"], iso(t["created_at"]) if t["created_at"] else None, iso(t["paid_at"]) if t["paid_at"] else "", t.get("user_name") or t["customer_name"],
                  t["customer_email"], (t["plan_snapshot"] or {}).get("name"), t["type"], t["billing_interval"], t["country_code"], t["currency_code"],
                  d(t, t["amount_minor"]), d(t, t["tax_minor"]), d(t, t["total_minor"]), d(t, t["refunded_minor"]), t["status"],
                  t["provider_order_id"] or "", t["provider_payment_id"] or "", t["failure_reason"] or ""] for t in rows]})
    return Response(content=csv.encode("utf-8"), headers={
        "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": f'attachment; filename="transactions-{datetime.now(timezone.utc).date().isoformat()}.csv"',
        "Cache-Control": "private, no-store"})


@router.get("/transactions/{id}")
def get_transaction(id: UuidPath):
    rows = query("SELECT t.*, u.full_name AS user_name FROM subscription_transactions t LEFT JOIN users u ON u.id = t.user_id WHERE t.id = $1", [id]).rows
    if not rows:
        raise not_found("Transaction not found")
    t = rows[0]
    refunds = query("SELECT id, provider_refund_id, amount_minor, status, reason, created_at FROM subscription_refunds WHERE transaction_id = $1 ORDER BY created_at", [t["id"]]).rows
    events = query("SELECT id, event_type, status, received_at FROM payment_webhook_events WHERE payload::text LIKE $1 ORDER BY received_at DESC LIMIT 50",
                   [f"%{t['provider_order_id'] or 'no-order'}%"]).rows
    return ok({
        **tx_row(t), "planSnapshot": t["plan_snapshot"], "receiptSentAt": t["receipt_sent_at"],
        "refunds": [{"id": r["id"], "providerRefundId": r["provider_refund_id"], "amountMinor": int(r["amount_minor"]), "status": r["status"], "reason": r["reason"], "createdAt": r["created_at"]} for r in refunds],
        "webhookEvents": [{"id": e["id"], "type": e["event_type"], "status": e["status"], "receivedAt": e["received_at"]} for e in events],
    })


# ------------------------------------------------------------------ webhooks
HOOK_SORTS = {"id": "seq_no", "type": "event_type", "status": "status", "received": "received_at"}


@router.get("/webhooks")
def list_webhooks(q: S.WebhooksQ = Depends(query_params(S.WebhooksQ))):
    params: list = []
    w: list[str] = []
    if q.q:
        params.append(like_pattern(q.q))
        w.append(f"(event_type ILIKE ${len(params)} OR event_id ILIKE ${len(params)})")
    counts = {r["status"]: int(r["n"]) for r in query(f"SELECT status, count(*) AS n FROM payment_webhook_events {'WHERE ' + ' AND '.join(w) if w else ''} GROUP BY 1", params).rows}
    counts["all"] = sum(counts.values())
    if q.status:
        params.append(q.status)
        w.append(f"status = ${len(params)}")
    rows, meta = page_rows(
        f"SELECT id, seq_no, event_id, event_type, status, error, attempts, received_at, processed_at, COUNT(*) OVER() AS total FROM payment_webhook_events {'WHERE ' + ' AND '.join(w) if w else ''} {order_by(HOOK_SORTS, q.sort, q.order, {'key': 'received', 'order': 'desc'}, 'id')}",
        params, q.page, q.pageSize)
    return ok([{"id": e["id"], "number": int(e["seq_no"]), "eventId": e["event_id"], "type": e["event_type"], "status": e["status"], "error": e["error"],
                "attempts": e["attempts"], "receivedAt": e["received_at"], "processedAt": e["processed_at"]} for e in rows], {**meta, "counts": counts})


@router.get("/webhooks/{id}")
def get_webhook(id: UuidPath):
    rows = query("SELECT * FROM payment_webhook_events WHERE id = $1", [id]).rows
    if not rows:
        raise not_found("Webhook event not found")
    e = rows[0]
    return ok({"id": e["id"], "number": int(e["seq_no"]), "eventId": e["event_id"], "type": e["event_type"], "status": e["status"], "error": e["error"],
               "attempts": e["attempts"], "receivedAt": e["received_at"], "processedAt": e["processed_at"], "payload": e["payload"]})


# ------------------------------------------------------------------ settings
@router.get("/settings")
def get_settings():
    return ok({"settings": billing_settings(), "defaults": DEFAULT_BILLING_SETTINGS})


@router.put("/settings")
def put_settings(request: Request, body: S.BillingSettingsBody, op: OperatorCtx = Depends(require_operator)):
    value = {**body.model_dump(), "expiryReminderDays": sorted(set(body.expiryReminderDays), reverse=True),
             "trialReminderDays": sorted(set(body.trialReminderDays), reverse=True), "trialPostExpiryDays": sorted(set(body.trialPostExpiryDays))}

    def run(db):
        db.query("INSERT INTO system_settings(key, value) VALUES ('billing', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [value])
        audit(db, **_act(op, request, "platform.billing_settings_updated", "system_settings", "billing", value))
    with_tx(run)
    return ok({"settings": billing_settings()})


# ------------------------------------------------------------------ Razorpay keys (/platform-admin/config/razorpay)
def _status() -> dict:
    c = credentials()
    row = stored_settings()
    return {"keyId": c["keyId"], "mode": mode_of(c["keyId"]), "source": c["source"], "keySecretSet": bool(c["keySecret"]),
            "webhookSecretSet": bool(c["webhookSecret"]), "webhookSource": c["webhookSource"],
            "adminKeysSaved": bool(row and (row["value"] or {}).get("keyId")), "updatedAt": row["updated_at"] if row else None,
            "encryptionConfigured": encryption_available()}


@razorpay_router.get("")
def rz_status():
    return ok(_status())


@razorpay_router.put("")
def rz_save(request: Request, body: S.RazorpayBody, op: OperatorCtx = Depends(require_operator)):
    if not encryption_available():
        raise AppError(503, "ENCRYPTION_NOT_CONFIGURED", "Set SETTINGS_ENCRYPTION_KEY in the backend environment, restart the API, then save the keys. It protects the secrets in the database.")

    def run(db):
        rows = db.query("SELECT value FROM system_settings WHERE key = 'razorpay' FOR UPDATE").rows
        cur = rows[0]["value"] if rows else {}
        if not body.keySecret:
            # keeping the stored secret is only right while the Key ID is unchanged: a secret never belongs to a different key
            if not cur.get("keySecretEnc"):
                raise bad_request("Enter the Key Secret.")
            if cur.get("keyId") and cur["keyId"] != body.keyId:
                raise bad_request("You changed the Key ID, so enter its Key Secret as well.")
        nxt = {
            "keyId": body.keyId,
            "keySecretEnc": encrypt_secret(body.keySecret) if body.keySecret else cur.get("keySecretEnc"),
            "webhookSecretEnc": None if body.clearWebhookSecret else encrypt_secret(body.webhookSecret) if body.webhookSecret else cur.get("webhookSecretEnc"),
        }
        db.query("INSERT INTO system_settings(key, value) VALUES ('razorpay', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()", [nxt])
        # the audit entry records what changed, never a secret
        audit(db, actor_operator_id=op.operator.id, action="platform.razorpay_updated", entity_type="system_settings", entity_id="razorpay", ip=client_ip(request),
              metadata={"keyId": body.keyId, "mode": mode_of(body.keyId), "keySecretChanged": bool(body.keySecret),
                        "webhookSecretChanged": bool(body.webhookSecret), "webhookSecretCleared": bool(body.clearWebhookSecret)})
    with_tx(run)
    invalidate_credentials()
    return ok(_status())


@razorpay_router.delete("")
def rz_delete(request: Request, op: OperatorCtx = Depends(require_operator)):
    """Forget the keys entered here; payments then use the environment variables, if any."""
    def run(db):
        db.query("DELETE FROM system_settings WHERE key = 'razorpay'")
        audit(db, actor_operator_id=op.operator.id, action="platform.razorpay_removed", entity_type="system_settings", entity_id="razorpay", ip=client_ip(request))
    with_tx(run)
    invalidate_credentials()
    return ok(_status())


@razorpay_router.post("/test")
def rz_test():
    """Asks Razorpay to accept the keys currently in force. A read-only call: no order is created and no money moves."""
    c = credentials()
    if not c["keyId"] or not c["keySecret"]:
        raise bad_request("Save the Key ID and Key Secret first.")
    provider = get_provider()
    if not hasattr(provider, "check_credentials"):
        raise AppError(501, "NOT_SUPPORTED", "This provider cannot test keys.")
    provider.check_credentials()
    return ok({"ok": True, "keyId": c["keyId"], "mode": mode_of(c["keyId"]), "source": c["source"]})


# ------------------------------------------------------------------ application settings (/platform-admin/config/app)
def _app_status() -> dict:
    rows = query("SELECT updated_at FROM system_settings WHERE key = $1", [rs.SETTINGS_KEY]).rows
    logo = email_logo.info()
    return {"fields": rs.describe(), "encryptionConfigured": encryption_available(), "updatedAt": rows[0]["updated_at"] if rows else None,
            "logo": {"hasLogo": bool(logo), "version": logo["version"] if logo else None, "updatedAt": logo["updatedAt"] if logo else None, "maxKb": email_logo.MAX_BYTES // 1024}}


@app_config_router.get("")
def app_cfg_get():
    rs.invalidate()
    return ok(_app_status())


@app_config_router.put("")
def app_cfg_save(request: Request, body: S.AppConfigBody, op: OperatorCtx = Depends(require_operator)):
    if any(rs.FIELDS.get(k, {}).get("secret") and v for k, v in body.values.items()) and not encryption_available():
        raise AppError(503, "ENCRYPTION_NOT_CONFIGURED", "Set SETTINGS_ENCRYPTION_KEY in the backend environment, restart the API, then save the password. It protects secrets in the database.")

    def run(db):
        names = rs.apply_changes(db, body.values)
        # the audit entry names what changed, never a value
        audit(db, actor_operator_id=op.operator.id, action="platform.app_config_updated", entity_type="system_settings", entity_id=rs.SETTINGS_KEY, ip=client_ip(request),
              metadata={"changed": names})
    with_tx(run)
    return ok(_app_status())


@app_config_router.post("/test-smtp")
def app_cfg_test_smtp():
    """Connects and signs in to the mail server with the saved settings. Sends no email."""
    from app.notifications.mailer import check_smtp
    try:
        return ok(check_smtp())
    except Exception as e:  # noqa: BLE001
        raise bad_request(f"The mail server did not accept the settings: {e}")


@app_config_router.put("/logo")
def app_cfg_logo_save(request: Request, body: S.EmailLogoBody, op: OperatorCtx = Depends(require_operator)):
    """The image shown in the header of every email (PNG or JPG, up to 500 KB)."""
    def run(db):
        saved = email_logo.save(db, body.contentType, body.data)
        audit(db, actor_operator_id=op.operator.id, action="platform.email_logo_updated", entity_type="system_settings", entity_id=email_logo.KEY,
              ip=client_ip(request), metadata={"bytes": saved["bytes"], "contentType": body.contentType})
    with_tx(run)
    return ok(_app_status())


@app_config_router.delete("/logo")
def app_cfg_logo_remove(request: Request, op: OperatorCtx = Depends(require_operator)):
    def run(db):
        email_logo.remove(db)
        audit(db, actor_operator_id=op.operator.id, action="platform.email_logo_removed", entity_type="system_settings", entity_id=email_logo.KEY, ip=client_ip(request))
    with_tx(run)
    return ok(_app_status())
