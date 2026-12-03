"""Client-based renewal management (company workspaces): clients, services, terms, payments, reminders, reports."""
from app.database.session import query
from app.notifications.dispatcher import dispatch_client_due, dispatch_due
from tests.helpers import add_member, new_company, new_user, today, uniq


def setup_company(app):
    owner = new_user(app, "own")
    ws = new_company(owner)
    cl = owner.post(f"/workspaces/{ws}/clients", {"companyName": f"Globex {uniq()}", "contactPerson": "Hank", "primaryEmail": f"hank-{uniq()}@globex.test",
                                                  "phone": "+1 555 123 4567", "websiteUrl": "", "logoUrl": ""})
    assert cl.status == 201, cl.body
    return owner, ws, cl.data


def service(owner, ws, client_id, **over):
    body = {"clientId": client_id, "name": f"example-{uniq()}.com", "domainName": f"{uniq()}.com", "provider": "GoDaddy", "startDate": today(-300),
            "expiryDate": today(20), "renewalPeriod": "yearly", "amount": "100.00", "taxAmount": "18.00", **over}
    r = owner.post(f"/workspaces/{ws}/client-services", body)
    assert r.status == 201, r.body
    return r.data


def test_clients_are_company_only_and_unique_per_workspace(app):
    owner, ws, client = setup_company(app)
    assert client["code"].startswith("CLT-") and client["websiteUrl"] is None
    assert owner.get(f"/workspaces/{owner.personal_id}/clients").status == 403, "personal workspaces never get client management"
    dup = owner.post(f"/workspaces/{ws}/clients", {"companyName": client["companyName"].upper(), "contactPerson": "x", "primaryEmail": "a@b.test", "phone": "+1 555 123 4567"})
    assert dup.status == 409 and "already exists" in dup.error["message"]
    bad = owner.post(f"/workspaces/{ws}/clients", {"companyName": "", "contactPerson": "", "primaryEmail": "bad", "phone": "x"})
    assert bad.status == 400 and {"companyName", "primaryEmail", "phone"} <= set(bad.error["details"])
    outsider = new_user(app)
    assert outsider.get(f"/workspaces/{ws}/clients").status == 404


def test_service_creation_schedules_reminders_idempotently_and_dedupes_services(app):
    owner, ws, client = setup_company(app)
    s = service(owner, ws, client["id"], clientNotificationEmails=["extra@globex.test"], reference="secret-ref-1")
    assert s["code"].startswith("SVC-") and s["hasReference"] is True and "reference" not in s
    assert s["totalAmount"] == "118.00" and s["displayStatus"] in ("expiring_soon", "active") and s["currentTermNo"] == 1
    n_client = query("SELECT count(*) AS c FROM client_notification_logs WHERE service_id = $1 AND audience = 'client'", [s["id"]]).rows[0]["c"]
    assert n_client > 0
    # the client's own mailbox, the extra address and (for staff) alerts exist
    to = {r["recipient_email"] for r in query("SELECT recipient_email FROM client_notification_logs WHERE service_id = $1 AND audience = 'client'", [s["id"]]).rows}
    assert to == {client["primaryEmail"].lower(), "extra@globex.test"}
    assert query("SELECT count(*) AS c FROM notifications WHERE kind = 'client_reminder' AND service_renewal_id = $1", [s["currentTermId"]]).rows[0]["c"] > 0
    dup = owner.post(f"/workspaces/{ws}/client-services", {"clientId": client["id"], "name": s["name"], "domainName": s["domainName"], "startDate": today(-300),
                                                           "expiryDate": today(20), "renewalPeriod": "yearly", "amount": "1"})
    assert dup.status == 409
    assert owner.get(f"/workspaces/{ws}/client-services/{s['id']}/reference").data == {"reference": "secret-ref-1"}
    assert query("SELECT count(*) AS c FROM renewal_activity_logs WHERE service_id = $1 AND action = 'service.reference_viewed'", [s["id"]]).rows[0]["c"] == 1
    enc = query("SELECT reference_enc FROM client_services WHERE id = $1", [s["id"]]).rows[0]["reference_enc"]
    assert "secret-ref-1" not in enc


def test_renew_closes_term_records_payment_and_replans(app):
    owner, ws, client = setup_company(app)
    s = service(owner, ws, client["id"])
    pay = {"paymentDate": today(0), "amount": "118.00", "method": "bank_transfer", "status": "paid"}
    stale = owner.post(f"/workspaces/{ws}/client-services/{s['id']}/renew", {"expectedExpiryDate": today(1), "payment": pay})
    assert stale.status == 409, "a stale screen cannot renew twice"
    short = owner.post(f"/workspaces/{ws}/client-services/{s['id']}/renew", {"payment": {**pay, "amount": "10"}})
    assert short.status == 400 and "does not cover" in short.error["message"]
    over = owner.post(f"/workspaces/{ws}/client-services/{s['id']}/renew", {"payment": {**pay, "amount": "500"}})
    assert over.status == 400 and "more than the renewal total" in over.error["message"]
    r = owner.post(f"/workspaces/{ws}/client-services/{s['id']}/renew", {"expectedExpiryDate": s["expiryDate"], "payment": pay})
    assert r.status == 201, r.body
    assert r.data["service"]["expiryDate"] > s["expiryDate"] and r.data["service"]["currentTermNo"] == 2
    assert r.data["term"]["termNo"] == 2 and r.data["payment"]["status"] == "paid"
    hist = owner.get(f"/workspaces/{ws}/client-services/{s['id']}/history").data
    assert [t["status"] for t in hist["terms"]] == ["current", "renewed"] and hist["terms"][1]["paymentStatus"] in ("unpaid", "paid", "partial")
    # old term's pending reminders are cancelled; the new term has its own
    old = s["currentTermId"]
    assert query("SELECT count(*) AS c FROM client_notification_logs WHERE service_renewal_id = $1 AND status = 'pending'", [old]).rows[0]["c"] == 0
    assert query("SELECT count(*) AS c FROM client_notification_logs WHERE service_renewal_id = $1", [r.data["term"]["id"]]).rows[0]["c"] > 0
    again = owner.post(f"/workspaces/{ws}/client-services/{s['id']}/renew", {"expectedExpiryDate": s["expiryDate"], "payment": pay})
    assert again.status == 409, "the double click is harmless"


def test_part_payments_and_status_rules(app):
    owner, ws, client = setup_company(app)
    s = service(owner, ws, client["id"], amount="100.00", taxAmount="0")
    term = s["currentTermId"]
    p1 = owner.post(f"/workspaces/{ws}/service-renewals/{term}/payments", {"paymentDate": today(0), "amount": "40", "method": "cash", "status": "partially_paid"})
    assert p1.status == 201
    assert owner.post(f"/workspaces/{ws}/service-renewals/{term}/payments", {"paymentDate": today(0), "amount": "60", "method": "cash", "status": "partially_paid"}).status == 400, "settling must be 'paid'"
    p2 = owner.post(f"/workspaces/{ws}/service-renewals/{term}/payments", {"paymentDate": today(0), "amount": "60", "method": "upi", "status": "paid"})
    assert p2.status == 201
    full = owner.get(f"/workspaces/{ws}/client-services/{s['id']}").data
    assert full["collected"] == "100.00" and full["balance"] == 0
    assert owner.patch(f"/workspaces/{ws}/renewal-payments/{p2.data['id']}", {"status": "refunded"}).data["status"] == "refunded"
    assert owner.get(f"/workspaces/{ws}/client-services/{s['id']}").data["collected"] == "40.00"
    lst = owner.get(f"/workspaces/{ws}/renewal-payments").data
    assert lst["totals"] == [{"currency": "USD", "amount": "40.00"}]


def test_cancel_reactivate_pending_and_manual_reminders(app):
    owner, ws, client = setup_company(app)
    s = service(owner, ws, client["id"])
    assert owner.post(f"/workspaces/{ws}/client-services/{s['id']}/renewal-pending", {"pending": True}).data["displayStatus"] == "renewal_pending"
    q = owner.post(f"/workspaces/{ws}/client-services/{s['id']}/send-reminder", {"audience": "client"})
    assert q.status == 200 and q.data["queued"] >= 1
    assert owner.post(f"/workspaces/{ws}/client-services/{s['id']}/cancel").data["displayStatus"] == "cancelled"
    assert query("SELECT count(*) AS c FROM client_notification_logs WHERE service_id = $1 AND status = 'pending' AND origin = 'schedule'", [s["id"]]).rows[0]["c"] == 0
    assert owner.patch(f"/workspaces/{ws}/client-services/{s['id']}", {"notes": "x"}).status == 409
    assert owner.post(f"/workspaces/{ws}/client-services/{s['id']}/send-reminder", {}).status == 404
    back = owner.post(f"/workspaces/{ws}/client-services/{s['id']}/reactivate")
    assert back.status == 200 and back.data["status"] == "active"
    assert query("SELECT count(*) AS c FROM client_notification_logs WHERE service_id = $1 AND status = 'pending' AND origin = 'schedule'", [s["id"]]).rows[0]["c"] > 0


def test_client_emails_are_sent_by_the_worker_only_with_consent(app):
    owner, ws, client = setup_company(app)
    s = service(owner, ws, client["id"], expiryDate=today(0), startDate=today(-365))
    query("UPDATE client_notification_logs SET scheduled_for = now() - interval '1 minute', next_attempt_at = now() - interval '1 minute' WHERE service_id = $1", [s["id"]])
    sent = []
    mail = {"send_mail": lambda **m: (sent.append(m), {"provider": "test"})[1]}
    dispatch_client_due(mail, limit=500)
    mine = [m for m in sent if client["primaryEmail"].lower() == m["to"]]
    assert mine, "the client's own address received its reminder"
    assert all("Our Software Solutions Team" in m["text"] or "Regards" in m["text"] for m in mine)
    assert not any("/app/" in m["html"] for m in mine), "clients never receive a link into the app"
    # consent withdrawn: pending client mail is cancelled and later rows are skipped
    assert owner.put(f"/workspaces/{ws}/clients/{client['id']}/notification-preferences", {"emailEnabled": False}).status == 200
    assert query("SELECT count(*) AS c FROM client_notification_logs WHERE client_id = $1 AND audience = 'client' AND status = 'pending'", [client["id"]]).rows[0]["c"] == 0
    # failed rows can be retried by staff
    row = query("SELECT id FROM client_notification_logs WHERE service_id = $1 AND status = 'sent' LIMIT 1", [s["id"]]).rows[0]
    assert owner.post(f"/workspaces/{ws}/client-notifications/{row['id']}/retry").status == 409
    query("UPDATE client_notification_logs SET status = 'failed' WHERE id = $1", [row["id"]])
    assert owner.post(f"/workspaces/{ws}/client-notifications/{row['id']}/retry").data == {"retried": True}


def test_settings_dashboard_calendar_and_reports(app):
    owner, ws, client = setup_company(app)
    s1 = service(owner, ws, client["id"], expiryDate=today(5))
    s2 = service(owner, ws, client["id"], expiryDate=today(-3), startDate=today(-400))
    st = owner.put(f"/workspaces/{ws}/client-settings", {"clientReminderDays": [30, 7, 0, 7], "internalReminderDays": [7, 0, -1], "notifyClients": True,
                                                        "notifyInternal": True, "internalEmails": ["boss@acme.test"], "expiringSoonDays": 45})
    assert st.status == 200 and st.data["clientReminderDays"] == [30, 7, 0] and st.data["expiringSoonDays"] == 45
    assert owner.put(f"/workspaces/{ws}/client-settings", {"clientReminderDays": [], "internalReminderDays": [7], "notifyClients": True, "notifyInternal": True}).status == 400
    dash = owner.get(f"/workspaces/{ws}/client-dashboard").data
    m = dash["metrics"]
    assert m["totalClients"] == 1 and m["activeServices"] == 2 and m["overdue"] == 1 and m["dueIn7Days"] == 1
    assert [x["id"] for x in dash["overdue"]] == [s2["id"]] and [x["id"] for x in dash["upcoming"]] == [s1["id"]]
    assert owner.get(f"/workspaces/{ws}/client-services?window=overdue").data[0]["id"] == s2["id"]
    assert owner.get(f"/workspaces/{ws}/client-services?status=expired").meta["total"] == 1
    cal = owner.get(f"/workspaces/{ws}/client-services/calendar?month={today(5)[:7]}").data
    assert s1["id"] in [x["id"] for x in cal]
    assert owner.get(f"/workspaces/{ws}/client-services/calendar?month=2026-13").error["details"]["month"] == "Use YYYY-MM"
    for t in ("client_wise", "service_wise", "upcoming", "overdue", "monthly_revenue", "yearly_revenue", "payment_collection", "client_history"):
        rep = owner.get(f"/workspaces/{ws}/client-reports/{t}")
        assert rep.status == 200 and rep.data["columns"], t
    csv = owner.http.get(f"/api/v1/workspaces/{ws}/client-reports/overdue?format=csv")
    assert csv.status_code == 200 and "Client,Service" in csv.text
    assert owner.get(f"/workspaces/{ws}/client-reports/bogus").status == 400


def test_member_permissions_on_clients(app):
    owner, ws, client = setup_company(app)
    member = new_user(app, "mem")
    add_member(owner, ws, member, "member")
    assert member.get(f"/workspaces/{ws}/clients").status == 200
    assert member.post(f"/workspaces/{ws}/clients", {"companyName": "X", "contactPerson": "x", "primaryEmail": "a@b.test", "phone": "+1 555 123 4567"}).status == 403
    assert member.put(f"/workspaces/{ws}/client-settings", {"clientReminderDays": [1], "internalReminderDays": [1], "notifyClients": True, "notifyInternal": True}).status == 403
    assert member.get(f"/workspaces/{ws}/client-notifications?channel=in_app").status == 200
    # a service category is a manager-level tool
    assert member.post(f"/workspaces/{ws}/service-categories", {"name": "Cloud"}).status == 403
    assert owner.post(f"/workspaces/{ws}/service-categories", {"name": f"Cloud {uniq()}"}).status == 201


def test_services_list_start_and_expiry_dates_filter_and_sort_by_month(app):
    owner, ws, client = setup_company(app)
    a = service(owner, ws, client["id"], name="A-jan", startDate="2026-01-10", expiryDate="2027-01-09")
    b = service(owner, ws, client["id"], name="B-mar", startDate="2026-03-05", expiryDate="2027-03-04")
    c = service(owner, ws, client["id"], name="C-jan2", startDate="2026-01-25", expiryDate="2026-06-30")
    assert (a["startDate"], a["expiryDate"]) == ("2026-01-10", "2027-01-09")
    names = lambda q: [x["name"] for x in owner.get(f"/workspaces/{ws}/client-services?{q}").data]  # noqa: E731
    assert names("startMonth=2026-01&sort=start") == ["A-jan", "C-jan2"]
    assert names("startMonth=2026-03") == ["B-mar"]
    assert names("expiryMonth=2027-01") == ["A-jan"]
    assert names("expiryMonth=2026-06") == ["C-jan2"]
    assert names("startFrom=2026-01-20&startTo=2026-03-31&sort=start&order=desc") == ["B-mar", "C-jan2"]
    assert names("sort=start&order=asc") == ["A-jan", "C-jan2", "B-mar"]
    assert names("sort=expiry&order=desc") == ["B-mar", "A-jan", "C-jan2"]
    bad = owner.get(f"/workspaces/{ws}/client-services?startMonth=2026-13")
    assert bad.status == 400 and bad.error["details"]["startMonth"] == "Use YYYY-MM"
    assert b["id"] and c["id"]


def test_one_client_dashboard_is_scoped_to_that_client(app):
    owner, ws, c1 = setup_company(app)
    c2 = owner.post(f"/workspaces/{ws}/clients", {"companyName": f"Initech {uniq()}", "contactPerson": "Bill", "primaryEmail": f"b-{uniq()}@i.test",
                                                  "phone": "+1 555 123 4567"}).data
    s1 = service(owner, ws, c1["id"], expiryDate=today(5))
    s2 = service(owner, ws, c2["id"], expiryDate=today(-3), startDate=today(-400))
    one = owner.get(f"/workspaces/{ws}/client-dashboard?clientId={c1['id']}").data
    assert [x["id"] for x in one["upcoming"]] == [s1["id"]] and one["overdue"] == [] and one["metrics"]["activeServices"] == 1
    two = owner.get(f"/workspaces/{ws}/client-dashboard?clientId={c2['id']}").data
    assert [x["id"] for x in two["overdue"]] == [s2["id"]] and two["upcoming"] == []


def test_renewal_due_emails_use_the_wording_set_in_the_admin_panel(app):
    from app.notifications.dispatcher import dispatch_due
    from tests.helpers import new_operator
    op = new_operator(app)
    cur = op.get("/platform-admin/reminder-emails")
    assert cur.status == 200 and cur.data["customised"] is False and "{renewal}" in cur.data["placeholders"]["reminder"]
    c = cur.data["content"]
    pv = op.post("/platform-admin/reminder-emails/preview", {"kind": "client", "subject": "{tag}: {service}", "body": "Hello {client}. {unknown} {details}"})
    assert pv.data["subject"] == "Renewal Reminder: globextraders.in" and pv.data["body"].startswith("Hello Globex Traders. {unknown} - Client:")
    try:
        c["reminder"] = {"subject": "[Action] {renewal} {when}", "body": "Hi {name}, {renewal}{vendor_part} {expiry_phrase} in {workspace}.", "button": "Open it"}
        c["client"] = {"subject": "Due: {service} for {client}", "body": "Dear {client}, {service} ends {expiry_date}.\n\n{details}\n\nThanks, {signature}"}
        c["internal"] = {"subject": "TEAM {internal_tag}: {client}", "body": "{headline}\n{details}"}
        assert op.put("/platform-admin/reminder-emails", c).status == 200
        assert op.put("/platform-admin/reminder-emails", {**c, "reminder": {**c["reminder"], "subject": ""}}).status == 400

        owner, ws, client = setup_company(app)
        s = service(owner, ws, client["id"], expiryDate=today(0), startDate=today(-365), internalNotificationEmails=["team@acme.test"])
        row = query("SELECT subject, body_text FROM client_notification_logs WHERE service_id = $1 AND audience = 'client' LIMIT 1", [s["id"]]).rows[0]
        assert row["subject"].startswith("Due: ") and f"for {client['companyName']}" in row["subject"] and "Thanks, Our Software Solutions Team" in row["body_text"]
        assert query("SELECT subject FROM client_notification_logs WHERE service_id = $1 AND audience = 'internal' LIMIT 1", [s["id"]]).rows[0]["subject"].startswith("TEAM ")

        u = new_user(app)
        r = u.post(f"/workspaces/{u.personal_id}/renewals", {"name": f"Dyn {uniq()}", "vendor": "Acme", "startDate": today(-365), "expiryDate": today(0), "frequency": "yearly"}).data
        query("UPDATE notifications SET scheduled_for = now() - interval '1 minute', next_attempt_at = now() - interval '1 minute' WHERE renewal_id = $1", [r["id"]])
        sent = []
        dispatch_due({"send_mail": lambda **m: (sent.append(m), {"provider": "test"})[1]}, limit=500)
        mail = next(m for m in sent if m["to"] == u.email and r["name"] in m["subject"])
        assert mail["subject"] == f"[Action] {r['name']} expires today"
        assert f"{r['name']} (Acme) expires today ({today(0)}) in Personal." in mail["text"] and "Open it" in mail["html"]
    finally:
        reset = op.delete("/platform-admin/reminder-emails")
    assert reset.data["customised"] is False and reset.data["content"]["reminder"]["subject"] == "{renewal} {when}"
