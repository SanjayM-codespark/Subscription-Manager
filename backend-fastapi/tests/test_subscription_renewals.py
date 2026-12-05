"""Renew, auto-renew, suspend and resume: new terms, links, statuses, billing and reminders."""
from datetime import datetime, timezone

from app.database.session import query
from app.notifications.dispatcher import dispatch_client_due
from app.notifications.mailer import outbox
from app.services.invoice_service import generate_billing_row_invoices
from app.services.subscription_reminder_service import queue_due
from app.services.subscription_renewal_service import auto_renew_due
from app.utils.dates import add_days, add_months
from tests.helpers import today
from tests.test_client_subscriptions import new, setup
from tests.test_subscription_invoices import make, prepare


def parts(app, **over):
    owner, base, sub_url, schedule = prepare(app, **over)
    sub = owner.get(sub_url).data
    url = f"{base}/client-subscriptions"
    return owner, base, sub_url, url, sub, lambda i: owner.get(f"{url}/{i}/schedule").data


def test_renew_creates_a_linked_term_with_invoice_and_confirmation(app):
    owner, base, sub_url, url, sub, rows = parts(app)
    outbox.clear()
    r = owner.post(f"{sub_url}/renew", {"unitPrice": "1100"})
    assert r.status == 200, r.body
    new = r.data["subscription"]
    assert (new["startDate"], new["expiryDate"]) == (add_days(sub["expiryDate"], 1), add_months(sub["expiryDate"], 12))
    assert new["unitPrice"] == "1100.00" and new["renewedFromId"] == sub["id"] and new["details"] == sub["details"]
    old = owner.get(sub_url).data
    assert old["status"] == "renewed" and old["renewedToId"] == new["id"]
    assert r.data["warnings"] == [] and r.data["invoiceId"] and rows(new["id"])[0]["status"] == "invoiced"
    dispatch_client_due(limit=500)
    [mail] = [m for m in outbox if "renewed" in m["subject"].lower()]
    assert mail["attachments"], "the renewal invoice is attached"
    assert any(x["templateName"] == "Renewal confirmed" for x in owner.get(f"{base}/subscription-reminders/log").data)

    assert owner.post(f"{sub_url}/renew", {}).status == 409, "only once"
    assert owner.post(f"{sub_url}/cancel", {"reason": "x"}).status == 409, "cancel the new term first"
    assert owner.put(sub_url, {"startDate": sub["startDate"], "details": sub["details"], "expiryDate": "2028-06-30",
                               "expiryReason": "x"}).status == 409
    # a renewal cancelled before it starts frees the old term again
    assert owner.post(f"{url}/{new['id']}/cancel", {"reason": "mistake"}).status == 200
    assert owner.get(sub_url).data["status"] != "renewed"
    assert owner.post(f"{sub_url}/renew", {"createInvoice": False, "sendConfirmation": False}).status == 200


def test_renew_rules(app):
    owner, base, sub_url, url, sub, rows = parts(app)
    assert owner.post(f"{sub_url}/renew", {"startDate": sub["expiryDate"]}).status == 400
    assert owner.post(f"{sub_url}/suspend", {"reason": "unpaid"}).status == 200
    assert owner.post(f"{sub_url}/renew", {}).status == 409


def test_auto_renew_once_on_expiry(app):
    owner, base, sub_url, url, sub, rows = parts(app, startDate=add_days(add_months(today(0), -12), 1), autoRenew=True)
    assert sub["expiryDate"] == today(0), sub
    outbox.clear()
    assert auto_renew_due() >= 1
    old = owner.get(sub_url).data
    assert old["status"] == "renewed"
    new = owner.get(f"{url}/{old['renewedToId']}").data
    assert new["startDate"] == today(1) and new["autoRenew"] and len(rows(new["id"])) == 12
    assert query("SELECT count(*) AS n FROM client_notification_logs WHERE subscription_id = $1 AND template = 'renewal_confirmation'",
                 [new["id"]]).rows[0]["n"] == 1
    assert auto_renew_due() == 0
    owner.post(f"{url}/{new['id']}/cancel", {"reason": "client left"})
    assert auto_renew_due() == 0, "a cancelled renewal is not created again"


def test_suspend_pauses_billing_and_reminders_then_skips_the_paused_periods(app):
    owner, base, sub_url, url, sub, rows = parts(app, auto="issue", startDate=add_months(today(0), -2))
    start = sub["startDate"]
    r = owner.post(f"{sub_url}/suspend", {"reason": "unpaid", "fromDate": add_days(add_months(start, 1), -1)})
    assert r.status == 200 and r.data["status"] == "suspended", r.body
    assert make(owner, base, rows(sub["id"])[2], issue=True).status == 409
    generate_billing_row_invoices()
    assert {x["status"] for x in rows(sub["id"])} == {"scheduled"}
    ws = base.split("/")[-1]
    owner.put(f"{base}/subscription-reminders/settings", {"enabled": True, "minGapHours": 0})
    assert queue_due(datetime.now(timezone.utc).replace(hour=23), ws) == 0
    assert owner.post(f"{sub_url}/suspend", {"reason": "again"}).status == 409

    r = owner.post(f"{sub_url}/resume", {"extend": False})
    assert r.status == 200 and r.data["expiryDate"] == sub["expiryDate"], r.body
    got = [x["status"] for x in rows(sub["id"])]
    assert got[:4] == ["scheduled", "void", "scheduled", "scheduled"], "the period that began while suspended is not charged"


def test_resume_with_extension_moves_unbilled_periods_and_expiry(app):
    owner, base, sub_url, url, sub, rows = parts(app, startDate=add_months(today(0), -2))
    before = rows(sub["id"])
    since = add_days(today(0), -10)
    owner.post(f"{sub_url}/suspend", {"reason": "renovation", "fromDate": since})
    r = owner.post(f"{sub_url}/resume", {"extend": True})
    assert r.status == 200, r.body
    assert r.data["expiryDate"] == add_days(sub["expiryDate"], 10) and "10 days" in r.data["expiryReason"]
    after = rows(sub["id"])
    assert len(after) == len(before), "the same number of periods is charged"
    assert [a["amount"] for a in after] == [b["amount"] for b in before]
    for b, a in zip(before, after):
        shift = 10 if b["periodStart"] >= since else 0
        assert a["periodStart"] == add_days(b["periodStart"], shift), (b, a)
    assert after[-1]["periodEnd"] == add_days(before[-1]["periodEnd"], 10)
    # saving the subscription afterwards keeps the moved dates
    owner.put(sub_url, {"startDate": sub["startDate"], "details": sub["details"], "expiryDate": r.data["expiryDate"],
                        "expiryReason": r.data["expiryReason"], "taxRate": "8", "discountValue": "50"})
    assert [x["periodStart"] for x in rows(sub["id"])] == [x["periodStart"] for x in after]


def test_no_renewal_reminder_after_renewal(app):
    owner, base, sub_url, url, sub, rows = parts(app, startDate=add_days(add_months(today(30), -12), 1))
    assert sub["expiryDate"] == today(30)
    ws = base.split("/")[-1]
    owner.put(f"{base}/subscription-reminders/settings", {"enabled": True, "minGapHours": 0})
    owner.post(f"{sub_url}/renew", {"createInvoice": False, "sendConfirmation": False})
    queue_due(datetime.now(timezone.utc).replace(hour=23, minute=59), ws)
    assert query("SELECT count(*) AS n FROM client_notification_logs WHERE subscription_id = $1 AND message_code = 'upcoming_renewal'",
                 [sub["id"]]).rows[0]["n"] == 0


def test_renew_a_service_without_tax(app):
    owner, ws, url, client, service = setup(app, taxApplicable=False)
    sub = owner.post(url, new(client, service, activate=True)).data
    r = owner.post(f"{url}/{sub['id']}/renew", {"unitPrice": "350", "createInvoice": False, "sendConfirmation": False})
    assert r.status == 200, r.body
    assert (r.data["subscription"]["taxAmount"], r.data["subscription"]["unitPrice"]) == ("0.00", "350.00")
