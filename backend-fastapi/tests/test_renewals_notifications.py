"""Renewals, periods, payments, receipts, reminder planning, delivery worker, reports."""
from app.database.session import query
from app.notifications.dispatcher import dispatch_due, plan_all_reminders
from app.notifications.mailer import outbox
from tests.helpers import add_member, new_company, new_user, today, uniq


def renewal(c, ws, **over):
    body = {"name": f"Domain {uniq()}", "vendor": "Namecheap", "startDate": today(-300), "expiryDate": today(10), "frequency": "yearly",
            "expectedCost": "14.98", "currency": "usd", **over}
    r = c.post(f"/workspaces/{ws}/renewals", body)
    assert r.status == 201, r.body
    return r.data


def test_create_validates_and_schedules_reminders(app):
    u = new_user(app)
    ws = u.personal_id
    base = {"name": "X", "startDate": today(-300), "expiryDate": today(10), "frequency": "yearly"}
    bad = u.post(f"/workspaces/{ws}/renewals", {**base, "expiryDate": today(-400)})
    assert bad.status == 400 and bad.error["details"]["expiryDate"] == "Expiry date cannot be before the start date"
    assert u.post(f"/workspaces/{ws}/renewals", {**base, "frequency": "custom"}).status == 400
    assert u.post(f"/workspaces/{ws}/renewals", {**base, "expectedCost": "1.234"}).status == 400
    r = renewal(u, ws, expiryDate=today(45))
    assert r["currency"] == "USD" and r["condition"] == "upcoming" and r["number"] >= 1
    rows = query("SELECT channel, kind, status FROM notifications WHERE renewal_id = $1", [r["id"]]).rows
    # default offsets 30/7/1/0 x channels email/push/in_app, all pending
    assert len(rows) == 12 and {x["channel"] for x in rows} == {"email", "push", "in_app"} and {x["status"] for x in rows} == {"pending"}
    assert plan_all_reminders() >= 0
    assert query("SELECT count(*) AS c FROM notifications WHERE renewal_id = $1", [r["id"]]).rows[0]["c"] == 12, "planning is idempotent"


def test_condition_filter_sort_and_pagination(app):
    u = new_user(app)
    ws = u.personal_id
    a = renewal(u, ws, name="Alpha", expiryDate=today(5))
    b = renewal(u, ws, name="Bravo", expiryDate=today(-2), startDate=today(-400))
    c = renewal(u, ws, name="Charlie", expiryDate=today(0))
    cond = {x["name"]: x["condition"] for x in u.get(f"/workspaces/{ws}/renewals").data}
    assert cond == {"Alpha": "upcoming", "Bravo": "expired", "Charlie": "due_today"}
    assert [x["name"] for x in u.get(f"/workspaces/{ws}/renewals?condition=expired").data] == ["Bravo"]
    page = u.get(f"/workspaces/{ws}/renewals?pageSize=2&sort=name&order=desc")
    assert [x["name"] for x in page.data] == ["Charlie", "Bravo"] and page.meta["total"] == 3 and page.meta["hasNextPage"] is True
    assert u.get(f"/workspaces/{ws}/renewals?pageSize=1000").status == 400
    assert u.get(f"/workspaces/{ws}/renewals?q=alp").data[0]["id"] == a["id"]
    assert b["id"] and c["id"]


def test_complete_opens_next_period_records_payment_and_replans(app):
    u = new_user(app)
    ws = u.personal_id
    r = renewal(u, ws, expiryDate=today(10))
    done = u.post(f"/workspaces/{ws}/renewals/{r['id']}/complete", {"payment": {"method": "upi"}, "nextCost": "25.50"})
    assert done.status == 200, done.body
    d = done.data
    assert d["payment"]["amount"] == "14.98" and d["payment"]["method"] == "upi" and d["nextPeriodId"]
    assert d["renewal"]["expectedCost"] == "25.50" and d["renewal"]["expiryDate"] > r["expiryDate"]
    periods = u.get(f"/workspaces/{ws}/renewals/{r['id']}/periods").data
    assert [p["status"] for p in periods] == ["current", "completed"] and periods[1]["paymentCount"] == 1
    # old period's pending reminders are cancelled, the new period has its own
    assert query("SELECT count(*) AS c FROM notifications WHERE renewal_period_id = $1 AND status = 'pending' AND kind = 'reminder'", [d["completedPeriodId"]]).rows[0]["c"] == 0
    assert query("SELECT count(*) AS c FROM notifications WHERE renewal_period_id = $1 AND kind = 'reminder'", [d["nextPeriodId"]]).rows[0]["c"] > 0
    assert query("SELECT count(*) AS c FROM notifications WHERE kind = 'completion' AND renewal_id = $1", [r["id"]]).rows[0]["c"] == 1
    one = renewal(u, ws, frequency="one_time", expiryDate=today(30))
    assert u.post(f"/workspaces/{ws}/renewals/{one['id']}/complete").data["nextPeriodId"] is None
    assert u.post(f"/workspaces/{ws}/renewals/{one['id']}/complete").status == 409, "nothing left to complete"


def test_update_cancel_archive_and_bulk(app):
    u = new_user(app)
    ws = u.personal_id
    r = renewal(u, ws)
    assert u.patch(f"/workspaces/{ws}/renewals/{r['id']}", {}).status == 400
    up = u.patch(f"/workspaces/{ws}/renewals/{r['id']}", {"vendor": "GoDaddy", "expiryDate": today(40)})
    assert up.data["vendor"] == "GoDaddy" and up.data["expiryDate"] == today(40)
    assert u.patch(f"/workspaces/{ws}/renewals/{r['id']}", {"frequency": "custom"}).status == 400
    assert u.post(f"/workspaces/{ws}/renewals/{r['id']}/cancel").data["status"] == "cancelled"
    assert query("SELECT count(*) AS c FROM notifications WHERE renewal_id = $1 AND status = 'pending'", [r["id"]]).rows[0]["c"] == 0
    assert u.patch(f"/workspaces/{ws}/renewals/{r['id']}", {"vendor": "x"}).status == 409
    r2, r3 = renewal(u, ws), renewal(u, ws)
    out = u.post(f"/workspaces/{ws}/renewals/bulk", {"ids": [r2["id"], r3["id"], r["id"]], "action": "archive"})
    assert out.data == {"processed": 2, "skipped": 1} or out.data["processed"] >= 2


def test_assignee_scope_for_plain_members(app):
    owner, member = new_user(app, "own"), new_user(app, "mem")
    ws = new_company(owner)
    add_member(owner, ws, member)
    mine = renewal(owner, ws, assignedUserId=member.id)
    theirs = renewal(owner, ws)
    assert member.post(f"/workspaces/{ws}/renewals/{mine['id']}/complete").status == 200
    assert member.post(f"/workspaces/{ws}/renewals/{theirs['id']}/complete").status == 403
    assert member.post(f"/workspaces/{ws}/renewals", {"name": "n", "startDate": today(-1), "expiryDate": today(5), "frequency": "yearly"}).status == 403
    assert owner.post(f"/workspaces/{ws}/renewals", {"name": "n", "startDate": today(-1), "expiryDate": today(5), "frequency": "yearly", "assignedUserId": owner.id}).status == 201


def test_payments_correct_void_and_receipt_validation(app, tmp_path):
    u = new_user(app)
    ws = u.personal_id
    r = renewal(u, ws)
    p = u.post(f"/workspaces/{ws}/renewals/{r['id']}/payments", {"amount": 20, "paymentDate": today(0), "method": "card", "transactionRef": "REF"})
    assert p.status == 201 and p.data["amount"] == "20.00"
    c1 = u.post(f"/workspaces/{ws}/payments/{p.data['id']}/correct", {"amount": "21.00", "reason": "typo"})
    assert c1.status == 201 and c1.data["correctsPaymentId"] == p.data["id"]
    assert u.post(f"/workspaces/{ws}/payments/{p.data['id']}/correct", {"amount": "5", "reason": "again"}).status == 409, "already voided"
    listing = u.get(f"/workspaces/{ws}/payments").data
    assert [x["amount"] for x in listing["items"]] == ["21.00"] and listing["totals"] == [{"currency": "USD", "total": "21.00", "count": 1}]
    assert len(u.get(f"/workspaces/{ws}/payments?includeVoided=true").data["items"]) == 2
    pid = c1.data["id"]
    assert u.get(f"/workspaces/{ws}/payments/{pid}/receipt").status == 404
    assert u.raw("PUT", f"/workspaces/{ws}/payments/{pid}/receipt", b"not a pdf", "application/pdf").status_code == 400
    assert u.raw("PUT", f"/workspaces/{ws}/payments/{pid}/receipt", b"x", "text/plain").status_code == 400
    ok_ = u.raw("PUT", f"/workspaces/{ws}/payments/{pid}/receipt", b"%PDF-1.4 fake", "application/pdf")
    assert ok_.status_code == 200
    dl = u.http.get(f"/api/v1/workspaces/{ws}/payments/{pid}/receipt")
    assert dl.status_code == 200 and dl.content == b"%PDF-1.4 fake" and dl.headers["content-type"] == "application/pdf"
    assert dl.headers["cache-control"] == "private, no-store" and dl.headers["x-content-type-options"] == "nosniff"
    other = new_user(app)
    assert other.get(f"/workspaces/{ws}/payments/{pid}/receipt").status == 404


def test_reminder_rules_preferences_and_test_notification(app):
    u = new_user(app)
    ws = u.personal_id
    rules = u.put(f"/workspaces/{ws}/reminder-rules", {"days": [14, 3, 3, 0], "channels": {"email": True, "push": False}, "time": "10:30"})
    assert rules.data["days"] == [14, 3, 0] or sorted(rules.data["days"], reverse=True) == [14, 3, 0]
    assert rules.data["time"] == "10:30" and rules.data["customised"] is True and rules.data["channels"] == {"email": True, "push": False}
    assert u.put(f"/workspaces/{ws}/reminder-rules", {"days": [1], "time": "25:00"}).status == 400
    assert u.put(f"/workspaces/{ws}/notification-preferences", {"emailEnabled": False, "pushEnabled": True}).data == {"emailEnabled": False, "pushEnabled": True}
    assert u.post(f"/workspaces/{ws}/notifications/test").status == 201
    inbox = u.get("/notifications").data
    assert inbox["unreadCount"] >= 1 and u.post("/notifications/read-all").status == 200
    assert u.get("/notifications").data["unreadCount"] == 0


def test_worker_delivers_email_in_app_and_browser_alerts_and_respects_preferences(app):
    u = new_user(app)
    ws = u.personal_id
    r = renewal(u, ws, name=f"WorkerDomain {uniq()}", expiryDate=today(0), startDate=today(-365))
    # make everything due now
    query("UPDATE notifications SET scheduled_for = now() - interval '1 minute', next_attempt_at = now() - interval '1 minute' WHERE renewal_id = $1", [r["id"]])
    u.post("/devices", {"platform": "web", "token": "t" * 40})
    sent = []
    out = dispatch_due({"send_mail": lambda **m: (sent.append(m), {"provider": "test"})[1]}, limit=500)
    rows = {(x["channel"], x["status"]) for x in query("SELECT channel, status FROM notifications WHERE renewal_id = $1 AND scheduled_for <= now() AND kind = 'reminder'", [r["id"]]).rows}
    assert ("email", "sent") in rows and ("in_app", "sent") in rows and ("push", "sent") in rows
    assert any(m["to"] == u.email and r["name"] in m["subject"] for m in sent)
    alerts = u.get("/notifications/alerts?after=0").data
    assert any(r["name"] in a["title"] for a in alerts["items"])
    assert out["claimed"] > 0 and out["failed"] == 0
    # email turned off by the user: skipped, not sent
    r2 = renewal(u, ws, name=f"NoMail {uniq()}", expiryDate=today(0), startDate=today(-365))
    u.put(f"/workspaces/{ws}/notification-preferences", {"emailEnabled": False, "pushEnabled": True})
    query("UPDATE notifications SET scheduled_for = now() - interval '1 minute', next_attempt_at = now() - interval '1 minute' WHERE renewal_id = $1", [r2["id"]])
    sent.clear()
    dispatch_due({"send_mail": lambda **m: (sent.append(m), {"provider": "test"})[1]}, limit=500)
    st = {x["channel"]: x["status"] for x in query("SELECT channel, status FROM notifications WHERE renewal_id = $1 AND scheduled_for <= now() AND kind = 'reminder' AND dedupe_key LIKE '%:0:%'", [r2["id"]]).rows}
    assert st["email"] == "skipped" and not [m for m in sent if r2["name"] in m["subject"]]


def test_worker_retries_with_backoff_then_fails_permanently(app):
    u = new_user(app)
    r = renewal(u, u.personal_id, name=f"Flaky {uniq()}", expiryDate=today(0), startDate=today(-365))
    query("UPDATE notifications SET scheduled_for = now() - interval '1 minute', next_attempt_at = now() - interval '1 minute' WHERE renewal_id = $1 AND channel = 'email'", [r["id"]])

    def boom(**_):
        raise RuntimeError("smtp down")

    dispatch_due({"send_mail": boom}, limit=500)
    row = query("SELECT status, attempts, last_error, next_attempt_at > now() AS later FROM notifications WHERE renewal_id = $1 AND channel = 'email' AND scheduled_for <= now() LIMIT 1", [r["id"]]).rows[0]
    assert row["status"] == "pending" and row["attempts"] == 1 and "smtp down" in row["last_error"] and row["later"] is True
    query("UPDATE notifications SET attempts = 4, next_attempt_at = now() WHERE renewal_id = $1 AND channel = 'email'", [r["id"]])
    dispatch_due({"send_mail": boom}, limit=500)
    assert query("SELECT status FROM notifications WHERE renewal_id = $1 AND channel = 'email' AND scheduled_for <= now() LIMIT 1", [r["id"]]).rows[0]["status"] == "failed"


def test_dashboard_reports_csv_and_audit(app):
    u = new_user(app)
    ws = u.personal_id
    r = renewal(u, ws, expiryDate=today(5))
    u.post(f"/workspaces/{ws}/renewals/{r['id']}/payments", {"amount": "9.99", "paymentDate": today(0), "method": "cash"})
    dash = u.get(f"/workspaces/{ws}/dashboard").data
    assert dash["summary"]["activeRenewals"] == 1 and dash["summary"]["expiring7"] == 1
    assert dash["summary"]["paymentsThisMonth"][0]["currency"] == "USD"
    assert len(dash["lists"]["nextUpcoming"]) == 1
    cat = u.get(f"/workspaces/{ws}/reports").data
    assert {c["type"] for c in cat} >= {"upcoming", "expired", "history", "payments-monthly", "cost-by-category", "completions"}
    rep = u.get(f"/workspaces/{ws}/reports/upcoming").data
    assert rep["columns"][0] == "Name" and len(rep["rows"]) == 1
    csv = u.http.get(f"/api/v1/workspaces/{ws}/reports/payments-monthly?format=csv")
    assert csv.status_code == 200 and csv.headers["content-type"].startswith("text/csv") and csv.text.startswith("﻿Month,Currency,Payments,Total")
    assert u.get(f"/workspaces/{ws}/reports/nope").status == 400
    assert u.get(f"/workspaces/{ws}/reports/upcoming?from={today(10)}&to={today(1)}").status == 400
    logs = u.get(f"/workspaces/{ws}/audit-logs").data
    assert any(x["action"] == "renewal.created" for x in logs)
