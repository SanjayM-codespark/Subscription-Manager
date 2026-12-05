"""Subscription reminders: off by default, one per step, stop when paid, skip, templates, manual sends and access."""
from datetime import datetime, timezone

from app.database.session import query
from app.notifications.dispatcher import dispatch_client_due
from app.notifications.mailer import outbox
from app.services.subscription_reminder_service import queue_due
from tests.helpers import add_member, new_user, today
from tests.test_subscription_invoices import make, prepare


def setup(app):
    owner, base, sub_url, schedule = prepare(app, startDate=today(0))
    invoice = make(owner, base, schedule()[0], issue=True).data   # due today
    return owner, base, sub_url, schedule, invoice, base.split("/")[-1]


def later():
    """Past any rule's send time, today, in every timezone used by the tests."""
    return datetime.now(timezone.utc).replace(hour=23, minute=0)


def turn_on(owner, base, **over):
    r = owner.put(f"{base}/subscription-reminders/settings", {"enabled": True, "minGapHours": 0, **over})
    assert r.status == 200, r.body
    overview = owner.get(f"{base}/subscription-reminders").data
    for rule in overview["rules"]:
        steps = [{**s} for s in rule["steps"]]
        r = owner.put(f"{base}/subscription-reminders/rules/{rule['id']}",
                      {"name": rule["name"], "type": rule["type"], "sendTime": "00:00", "skipWeekends": False, "steps": steps})
        assert r.status == 200, r.body
    return overview


def rows(workspace_id):
    return query("SELECT * FROM client_notification_logs WHERE workspace_id = $1 AND template = 'subscription_reminder' ORDER BY created_at",
                 [workspace_id]).rows


def test_nothing_is_sent_until_switched_on_then_once_only(app):
    owner, base, sub_url, schedule, invoice, ws = setup(app)
    assert queue_due(later(), ws) == 0
    assert owner.get(f"{base}/subscription-reminders").data["settings"]["enabled"] is False
    turn_on(owner, base)
    assert queue_due(later(), ws) == 1
    assert queue_due(later(), ws) == 0
    [row] = rows(ws)
    assert row["message_code"] == "payment_due" and invoice["invoiceNumber"] in row["subject"]
    outbox.clear()
    dispatch_client_due(limit=500)
    mails = [m for m in outbox if invoice["invoiceNumber"] in m["subject"]]
    assert len(mails) == 1 and mails[0]["attachments"][0]["content"].startswith(b"%PDF")


def test_a_paid_invoice_stops_the_queued_reminder(app):
    owner, base, sub_url, schedule, invoice, ws = setup(app)
    turn_on(owner, base)
    assert queue_due(later(), ws) == 1
    paid = owner.post(f"{base}/invoices/{invoice['id']}/payments", {"paymentDate": today(0), "amount": invoice["grandTotal"], "method": "cash"})
    assert paid.status == 201
    dispatch_client_due(limit=500)
    assert (rows(ws)[0]["status"], rows(ws)[0]["last_error"]) == ("skipped", "invoice paid or cancelled")
    assert queue_due(later(), ws) == 0


def test_upcoming_list_and_skipping_one(app):
    owner, base, sub_url, schedule, invoice, ws = setup(app)
    turn_on(owner, base)
    url = f"{base}/subscription-reminders/subscriptions/{sub_url.split('/')[-1]}"
    first = owner.get(url).data["upcoming"][0]
    assert (first["sendDate"], first["invoiceNumber"], first["skipped"]) == (today(0), invoice["invoiceNumber"], False)
    body = {"type": first["type"], "offsetDays": first["offsetDays"], "anchorDate": first["anchorDate"], "skipped": True}
    assert owner.put(f"{url}/skip", body).status == 200
    assert owner.get(url).data["upcoming"][0]["skipped"] is True
    assert queue_due(later(), ws) == 0
    owner.put(f"{url}/skip", {**body, "skipped": False})
    assert queue_due(later(), ws) == 1


def test_renewal_reminder_follows_the_assigned_rule(app):
    owner, base, sub_url, schedule = prepare(app, startDate=today(-300))
    ws = base.split("/")[-1]
    turn_on(owner, base)
    api = f"{base}/subscription-reminders"
    sub = owner.get(sub_url).data
    from app.utils.dates import diff_days
    offset = -diff_days(sub["expiryDate"], today(0))
    rule = owner.post(f"{api}/rules", {"name": "Today only", "type": "renewal", "sendTime": "00:00", "skipWeekends": False,
                                       "steps": [{"offsetDays": offset, "template": "final_reminder"}]})
    assert rule.status == 201, rule.body
    assert queue_due(later(), ws) == 0
    assert owner.put(f"{api}/subscriptions/{sub['id']}", {"renewalRuleId": rule.data["id"]}).status == 200
    assert queue_due(later(), ws) == 1
    assert rows(ws)[0]["message_code"] == "final_reminder"
    owner.post(f"{sub_url}/cancel", {"reason": "Left", "effectiveDate": today(0)})
    dispatch_client_due(limit=500)
    assert rows(ws)[0]["status"] == "skipped"


def test_templates_manual_send_and_access(app):
    owner, base, sub_url, schedule, invoice, ws = setup(app)
    api = f"{base}/subscription-reminders"
    bad = owner.put(f"{api}/templates/overdue", {"subject": "Hi {nobody}", "body": "x"})
    assert bad.status == 400 and "{nobody}" in bad.error["message"]
    assert owner.put(f"{api}/templates/invoice", {"subject": "Rent invoice {invoice_number}", "body": "Dear {contact_person}"}).status == 200
    outbox.clear()
    assert owner.post(f"{base}/invoices/{invoice['id']}/send", {}).status == 200
    dispatch_client_due(limit=500)
    assert any(m["subject"] == f"Rent invoice {invoice['invoiceNumber']}" for m in outbox)

    preview = owner.post(f"{api}/templates/overdue/preview", {"subject": "{invoice_number}", "body": "{balance}"}).data
    assert preview["subject"] == invoice["invoiceNumber"] and preview["sample"] is False
    sent = owner.post(f"{api}/send", {"template": "overdue", "invoiceId": invoice["id"]})
    assert sent.status == 200, sent.body
    assert owner.get(f"{api}/log").data[0]["automatic"] is False
    assert owner.delete(f"{api}/templates/invoice").data["custom"] is False

    default = next(r for r in owner.get(api).data["rules"] if r["isDefault"])
    assert owner.delete(f"{api}/rules/{default['id']}").status == 409
    member = new_user(app)
    add_member(owner, ws, member, "member")
    assert member.get(api).status == 200
    assert member.put(f"{api}/settings", {"enabled": True}).status == 403
    assert member.post(f"{api}/send", {"template": "overdue", "invoiceId": invoice["id"]}).status == 403
    other = prepare(app)
    assert other[0].post(f"{other[1]}/subscription-reminders/send", {"template": "overdue", "invoiceId": invoice["id"]}).status == 400
