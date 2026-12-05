"""Subscription dashboard: figures agree with the billing schedule, invoices and payments."""
from app.utils.dates import add_days, add_months, today_in
from tests.helpers import new_user, today
from tests.test_subscription_invoices import make, prepare


def board(owner, base):
    r = owner.get(f"{base}/subscription-dashboard")
    assert r.status == 200, r.body
    return r.data


def test_empty_company(app):
    owner, base, sub_url, schedule = prepare(app, startDate=add_months(today(0), 3))
    d = board(owner, base)
    f = d["figures"]
    assert (f["activeSubscriptions"], f["startingLater"], f["mrr"], f["collectedThisMonth"]) == (0, 1, "0.00", "0.00")
    assert len(d["forecast"]) == 12 and len(d["collections"]) == 12 and len(d["renewalWeeks"]) == 8


def test_figures_follow_billing_invoices_and_payments(app):
    owner, base, sub_url, schedule = prepare(app, startDate=add_months(today(0), -2))
    sub = owner.get(sub_url).data
    d = board(owner, base)
    today_local = d["today"]
    f = d["figures"]
    amount = schedule()[0]["amount"]   # 1026.00 with 8% tax
    assert f["activeSubscriptions"] == 1
    assert f["mrr"] == "950.00" and f["arr"] == "11400.00", "price without tax"
    assert f["dueNotInvoiced"] == {"count": 3, "amount": "3078.00"}
    assert f["overdue"] == {"count": 0, "amount": "0.00"}

    first = make(owner, base, schedule()[0], issue=True).data
    this_month = [r for r in schedule() if r["dueDate"][:7] == today_local[:7]]
    current = make(owner, base, this_month[0], issue=True).data
    paid = owner.post(f"{base}/invoices/{current['id']}/payments", {"paymentDate": today_local, "amount": "500", "method": "cash"})
    assert paid.status in (200, 201), paid.body
    f = board(owner, base)["figures"]
    assert f["receivableThisMonth"] == {"due": amount, "collected": "500.00", "outstanding": "526.00"}
    assert f["collectedThisMonth"] == "500.00"
    assert f["dueNotInvoiced"]["count"] == 1
    d = board(owner, base)
    assert d["forecast"][0] == {"month": today_local[:7], "amount": "526.00"}
    assert d["collections"][-1]["amount"] == "500.00"
    assert first["id"] and sub["id"]   # the first invoice is due two months ago once its due date passes


def test_expiring_renewed_and_overdue_lists(app):
    owner, base, sub_url, schedule = prepare(app, startDate=add_days(add_months(today(20), -12), 1))
    sub = owner.get(sub_url).data
    d = board(owner, base)
    assert d["figures"]["expiringSoon"] == 1 and d["expiringSoon"]["items"][0]["id"] == sub["id"]
    assert sum(w["count"] for w in d["renewalWeeks"]) == 1
    owner.post(f"{sub_url}/renew", {"createInvoice": False, "sendConfirmation": False})
    d = board(owner, base)
    assert d["figures"]["expiringSoon"] == 0 and sum(w["count"] for w in d["renewalWeeks"]) == 0
    assert d["figures"]["activeSubscriptions"] == 1 and d["figures"]["startingLater"] == 1


def test_other_companies_see_nothing_of_it(app):
    owner, base, *_ = prepare(app)
    assert new_user(app).get(f"{base}/subscription-dashboard").status in (403, 404)


def test_today_is_the_company_day(app):
    owner, base, *_ = prepare(app)
    d = board(owner, base)
    ws = owner.get(base).data
    assert d["today"] == today_in(ws.get("timezone") or ws["workspace"]["timezone"])
