"""Country-based pricing (modules/billing/pricing.js)."""
from __future__ import annotations

from typing import Optional

from app.core.errors import AppError, bad_request, not_found
from app.services.entitlements import billing_settings, normalize_features, normalize_limits, plan_highlights
from app.utils.money import _js_round, exponent_of, tax_for
from app.utils.num import num

INTERVALS = ["month", "year"]
INTERVAL_MONTHS = {"month": 1, "year": 12}


def _exp(c):
    e = exponent_of(c)
    return 2 if e is None else e


def market_dto(m) -> dict:
    return {
        "countryCode": m["country_code"], "name": m["name"], "currency": m["currency_code"], "exponent": _exp(m["currency_code"]),
        "callingCode": m["calling_code"], "taxLabel": m["tax_label"],
        "taxRatePercent": None if m["tax_rate_percent"] is None else num(m["tax_rate_percent"]), "taxNote": m["tax_note"],
        "isDefault": m["is_default"],
    }


def active_markets(db) -> list:
    return db.query("SELECT * FROM billing_markets WHERE is_active ORDER BY sort_order, name").rows


def resolve_market(db, country, settings) -> dict:
    """Which market prices a request for `country` (default-market fallback or 'unavailable', per platform setting)."""
    code = str(country).upper() if country else None
    markets = active_markets(db)
    direct = next((m for m in markets if code and m["country_code"] == code), None)
    if direct:
        return {"market": direct, "requested": code, "fallbackUsed": False, "unavailable": False}
    fallback = next((m for m in markets if m["is_default"]), None)
    if settings["unsupportedCountryBehavior"] == "fallback" and fallback:
        return {"market": fallback, "requested": code, "fallbackUsed": bool(code), "unavailable": False}
    return {"market": fallback, "requested": code, "fallbackUsed": False, "unavailable": True}


def price_dto(p, m) -> dict:
    tax = tax_for(int(p["amount_minor"]), m["tax_rate_percent"], p["tax_inclusive"])
    amount = int(p["amount_minor"])
    total = amount + (0 if p["tax_inclusive"] else tax)
    months = INTERVAL_MONTHS[p["billing_interval"]]
    return {
        "interval": p["billing_interval"], "currency": p["currency_code"], "exponent": _exp(p["currency_code"]),
        "amountMinor": amount, "taxMinor": tax, "totalMinor": total, "taxInclusive": p["tax_inclusive"],
        "perMonthMinor": _js_round(amount / months), "perMonthExact": amount % months == 0,
        "savingPercent": None,
        "taxLabel": m["tax_label"], "taxRatePercent": None if m["tax_rate_percent"] is None else num(m["tax_rate_percent"]),
        "taxNote": m["tax_note"],
    }


def trial_offer(plan, country_code) -> Optional[dict]:
    """The free trial a plan offers in a market, or None. Decided from the stored plan, never from anything the browser sends."""
    if not plan.get("trial_enabled") or not country_code:
        return None
    countries = plan.get("trial_countries")
    if countries and country_code not in countries:
        return None
    return {"days": int(plan["trial_days"]), "unit": "day"}


def plan_dto(p, prices, market) -> dict:
    by_interval = {}
    for i in p["billing_intervals"]:
        row = None
        if market:
            row = next((x for x in prices if x["plan_id"] == p["id"] and x["billing_interval"] == i and x["country_code"] == market["country_code"]), None)
        by_interval[i] = price_dto(row, market) if row else None
    month, year = by_interval.get("month"), by_interval.get("year")
    if month and year and month["totalMinor"] > 0:
        saving = _js_round((1 - year["totalMinor"] / (month["totalMinor"] * INTERVAL_MONTHS["year"])) * 100)
        year["savingPercent"] = saving if saving > 0 else None
    return {
        "code": p["code"], "name": p["name"], "description": p["description"], "audience": p["audience"],
        "recommended": p["is_recommended"], "intervals": p["billing_intervals"], "highlights": plan_highlights(p),
        "limits": normalize_limits(p["limits"]), "features": normalize_features(p["features"]), "prices": by_interval,
        "trial": trial_offer(p, market["country_code"] if market else None),
    }


def pricing_for(db, country) -> dict:
    """Everything the landing page needs for one country: published plans and their configured prices."""
    settings = billing_settings(db)
    r = resolve_market(db, country, settings)
    plans = db.query("SELECT * FROM subscription_plans WHERE is_published ORDER BY sort_order, name").rows
    if not r["unavailable"] and r["market"] and not r["market"]["is_default"] and settings["unsupportedCountryBehavior"] == "fallback":
        priced = db.query(
            "SELECT 1 FROM plan_prices x JOIN subscription_plans p ON p.id = x.plan_id WHERE x.is_active AND p.is_published AND x.country_code = $1 LIMIT 1",
            [r["market"]["country_code"]]).rowcount
        fallback = next((m for m in active_markets(db) if m["is_default"]), None)
        if not priced and fallback:
            r = {"market": fallback, "requested": r["requested"] or r["market"]["country_code"], "fallbackUsed": True, "unavailable": False}
    priced_market = None if r["unavailable"] else r["market"]
    prices = db.query("SELECT * FROM plan_prices WHERE is_active AND country_code = $1", [r["market"]["country_code"]]).rows if priced_market else []
    return {
        "requestedCountry": r["requested"],
        "market": market_dto(priced_market) if priced_market else None,
        "fallbackUsed": r["fallbackUsed"],
        "unavailable": r["unavailable"],
        "plans": [plan_dto(p, prices, priced_market) for p in plans],
    }


def market_list(db) -> dict:
    settings = billing_settings(db)
    markets = active_markets(db)
    default = next((m for m in markets if m["is_default"]), None)
    return {"defaultCountry": default["country_code"] if default else None,
            "unsupportedCountryBehavior": settings["unsupportedCountryBehavior"], "markets": [market_dto(m) for m in markets]}


def public_quote(q) -> dict:
    """What the browser may see of a quote."""
    return {
        "plan": {"code": q["plan"]["code"], "name": q["plan"]["name"]}, "interval": q["interval"],
        "countryCode": q["market"]["country_code"], "countryName": q["market"]["name"],
        "requestedCountry": q["requestedCountry"], "fallbackUsed": q["fallbackUsed"], "currency": q["currency"],
        "exponent": _exp(q["currency"]), "amountMinor": q["amountMinor"], "taxMinor": q["taxMinor"],
        "totalMinor": q["totalMinor"], "taxInclusive": q["taxInclusive"],
        "taxLabel": q["market"]["tax_label"], "taxNote": q["market"]["tax_note"],
    }


def quote(db, *, planCode, interval, country, expected: Optional[dict] = None) -> dict:
    """The authoritative price for a purchase, read from the database; only the choice is trusted from the browser."""
    if interval not in INTERVALS:
        raise bad_request("Choose monthly or yearly billing")
    rows = db.query("SELECT * FROM subscription_plans WHERE code = $1 AND is_published", [planCode]).rows
    if not rows:
        raise not_found("That plan is not available")
    plan = rows[0]
    if interval not in plan["billing_intervals"]:
        raise bad_request(f"The {plan['name']} plan is not offered with {'monthly' if interval == 'month' else 'yearly'} billing")
    settings = billing_settings(db)
    r = resolve_market(db, country, settings)
    if r["unavailable"] or not r["market"]:
        raise AppError(422, "MARKET_UNAVAILABLE", "Plans are not available for your country yet.")
    prows = db.query("SELECT * FROM plan_prices WHERE plan_id = $1 AND country_code = $2 AND billing_interval = $3 AND is_active",
                     [plan["id"], r["market"]["country_code"], interval]).rows
    if not prows:
        raise AppError(422, "PRICE_UNAVAILABLE",
                       f"The {plan['name']} plan has no {'monthly' if interval == 'month' else 'yearly'} price for {r['market']['name']}.")
    price = prows[0]
    dto = price_dto(price, r["market"])
    q = {
        "plan": plan, "price": price, "market": r["market"], "requestedCountry": r["requested"], "fallbackUsed": r["fallbackUsed"],
        "currency": price["currency_code"], "interval": interval, "amountMinor": dto["amountMinor"], "taxMinor": dto["taxMinor"],
        "totalMinor": dto["totalMinor"], "taxInclusive": price["tax_inclusive"], "dto": dto,
    }
    if expected and ((expected.get("totalMinor") is not None and expected["totalMinor"] != q["totalMinor"])
                     or (expected.get("currency") and expected["currency"] != q["currency"])):
        raise AppError(409, "PRICE_CHANGED", "The price changed. Please review the new amount before paying.", {"quote": public_quote(q)})
    return q


def plan_snapshot(plan) -> dict:
    """The plan fields kept on a transaction, so history shows what was bought even after the plan is edited."""
    return {"code": plan["code"], "name": plan["name"], "audience": plan["audience"],
            "limits": normalize_limits(plan["limits"]), "features": normalize_features(plan["features"])}
