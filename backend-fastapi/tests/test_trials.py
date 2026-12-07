"""Free trials without payment details: registration, activation at verification, entitlements, reminders, expiry, grace,
conversion through (fake) Razorpay, duplicate prevention, operator extension and holds. Razorpay is an in-memory fake."""
from datetime import datetime, timedelta, timezone

import pytest

from app.database.session import query
from app.notifications.mailer import outbox
from app.services import trial_service
from app.services.subscriptions_service import run_lifecycle
from tests.helpers import PASSWORD, Client, fake, last_mail, new_operator, proof_for, start_registration, token_in, uniq

B = "/platform-admin/billing"


@pytest.fixture(autouse=True)
def _trial_plans():
    query("DELETE FROM system_settings WHERE key = 'billing'")
    query("UPDATE subscription_plans SET trial_enabled = true, trial_days = CASE code WHEN 'starter' THEN 7 WHEN 'professional' THEN 14 ELSE 30 END, trial_countries = NULL")
    yield
    query("DELETE FROM system_settings WHERE key = 'billing'")
    query("UPDATE subscription_plans SET trial_enabled = false, trial_days = 7, trial_countries = NULL")


def register_trial(client, **over):
    password = over.pop("password", PASSWORD)
    body = {"planCode": "starter", "interval": "month", "countryCode": "IN", "email": f"trial-{uniq()}@test.local", "password": password,
            "confirmPassword": password, "fullName": "Trial Person", "phone": "+91 98765 43210", "acceptTerms": True, **over}
    return client.post("/auth/register-trial", body)


def trial_customer(app, verify=True, **over):
    """Registers for a trial, verifies the email and signs in. Returns the client."""
    c = Client(app)
    r = register_trial(c, **over)
    assert r.status == 201, r.body
    c.email = r.data["email"]
    if verify:
        assert c.post("/auth/verify-email", {"token": token_in(last_mail(c.email, "Verify your email"))}).status == 200
        login = c.post("/auth/login", {"email": c.email, "password": PASSWORD})
        assert login.status == 200, login.body
        c.csrf, c.id = login.data["csrfToken"], login.data["user"]["id"]
        c.personal_id = next(w["id"] for w in c.get("/workspaces").data if w["type"] == "personal")
    return c


def sub_of(c):
    return query("SELECT * FROM subscriptions WHERE user_id = (SELECT id FROM users WHERE email = $1)", [c.email]).rows[0]


def set_trial_end(c, delta: timedelta):
    """Moves the trial end relative to now (and its start before that, so the dates stay valid)."""
    end = datetime.now(timezone.utc) + delta
    query("UPDATE subscriptions SET trial_started_at = LEAST(trial_started_at, $2::timestamptz - interval '1 day'), trial_ends_at = $2, current_period_end = $2 WHERE id = $1",
          [sub_of(c)["id"], end])


def checkout_and_pay(c, plan="professional", interval="month", status="captured"):
    order = c.post("/subscriptions/me/checkout", {"planCode": plan, "interval": interval, "countryCode": sub_of(c)["country_code"]})
    assert order.status == 201, order.body
    payment = fake.pay(order.data["orderId"], status=status)
    return order, payment, c.post("/subscriptions/me/verify", proof_for(payment))


# ------------------------------------------------------------------ 1-4: registration for each trial length, and a plan without a trial
@pytest.mark.parametrize("plan,days", [("starter", 7), ("professional", 14), ("business", 30)])
def test_trial_registration_activates_after_verification_with_the_plans_duration(app, plan, days):
    anon = Client(app)
    offer = next(p for p in anon.get("/public/pricing?country=IN").data["plans"] if p["code"] == plan)
    assert offer["trial"] == {"days": days, "unit": "day"}
    orders_before = fake.order_calls
    c = Client(app)
    r = register_trial(c, planCode=plan)
    assert r.status == 201 and r.data["trialDays"] == days and r.data["verificationRequired"] is True
    # no payment of any kind was started
    assert fake.order_calls == orders_before
    assert query("SELECT count(*) AS n FROM subscription_transactions WHERE customer_email = $1", [r.data["email"]]).rows[0]["n"] == 0
    assert query("SELECT count(*) AS n FROM pending_registrations WHERE email = $1", [r.data["email"]]).rows[0]["n"] == 0
    s = query("SELECT * FROM subscriptions WHERE user_id = (SELECT id FROM users WHERE email = $1)", [r.data["email"]]).rows[0]
    assert s["status"] == "pending" and s["billing_model"] == "trial" and s["trial_started_at"] is None and s["trial_days_snapshot"] == days
    # not active, cannot sign in, until the mailbox is verified
    assert c.post("/auth/login", {"email": r.data["email"], "password": PASSWORD}).code == "EMAIL_NOT_VERIFIED"
    assert c.post("/auth/verify-email", {"token": token_in(last_mail(r.data["email"], "Verify your email"))}).status == 200
    s = query("SELECT * FROM subscriptions WHERE id = $1", [s["id"]]).rows[0]
    assert s["status"] == "trialing" and s["trial_started_at"] is not None
    assert s["trial_ends_at"] - s["trial_started_at"] == timedelta(days=days)
    assert s["current_period_end"] == s["trial_ends_at"]
    assert s["paid_started_at"] is None and s["trial_converted_at"] is None
    assert query("SELECT count(*) AS n FROM trial_history WHERE user_id = $1", [s["user_id"]]).rows[0]["n"] == 1
    login = c.post("/auth/login", {"email": r.data["email"], "password": PASSWORD})
    assert login.status == 200
    c.csrf = login.data["csrfToken"]
    me = c.get("/subscriptions/me").data["subscription"]
    assert me["status"] == "trialing" and me["trial"]["daysTotal"] == days and me["trial"]["remainingDays"] == days
    assert fake.order_calls == orders_before, "signing in and viewing the trial still creates no order"


def test_a_plan_without_a_trial_keeps_the_paid_flow(app):
    query("UPDATE subscription_plans SET trial_enabled = false WHERE code = 'professional'")
    anon = Client(app)
    offer = next(p for p in anon.get("/public/pricing?country=IN").data["plans"] if p["code"] == "professional")
    assert offer["trial"] is None
    r = register_trial(anon, planCode="professional")
    assert r.status == 422 and r.code == "TRIAL_NOT_AVAILABLE"
    reg = start_registration(Client(app), planCode="professional")
    assert reg.status == 201, "the existing pay-first registration is untouched"
    # the trial is available only in the markets the plan lists
    query("UPDATE subscription_plans SET trial_enabled = true, trial_countries = ARRAY['US'] WHERE code = 'starter'")
    assert next(p for p in anon.get("/public/pricing?country=IN").data["plans"] if p["code"] == "starter")["trial"] is None
    assert next(p for p in anon.get("/public/pricing?country=US").data["plans"] if p["code"] == "starter")["trial"]["days"] == 7
    assert register_trial(Client(app), planCode="starter", countryCode="IN").code == "TRIAL_NOT_AVAILABLE"


def test_the_browser_cannot_choose_the_trial_length_or_plan_eligibility(app):
    c = Client(app)
    r = register_trial(c, trialDays=365, trialEnabled=True, status="active")
    assert r.status == 201
    assert query("SELECT trial_days_snapshot AS d FROM subscriptions WHERE user_id = (SELECT id FROM users WHERE email = $1)", [r.data["email"]]).rows[0]["d"] == 7


# ------------------------------------------------------------------ 7: entitlements are the plan's, frozen at sign-up
def test_trial_gets_the_selected_plans_limits_and_nothing_more(app):
    starter = trial_customer(app, planCode="starter")
    ent = starter.get(f"/workspaces/{starter.personal_id}/entitlements").data
    assert ent["limits"]["maxActiveRenewals"] == 15 and ent["features"]["auditHistory"] is False and (ent["limits"]["maxCompanies"], ent["limits"]["maxMembers"]) == (1, 2)
    pro = trial_customer(app, planCode="professional")
    ent = pro.get(f"/workspaces/{pro.personal_id}/entitlements").data
    assert ent["limits"]["maxActiveRenewals"] == 100 and ent["features"]["auditHistory"] is True and (ent["limits"]["maxCompanies"], ent["limits"]["maxMembers"]) == (1, 8)
    company = lambda: pro.post("/workspaces", {"name": f"Pro {uniq()}", "timezone": "UTC", "currency": "USD"}).status  # noqa: E731
    assert company() == 201
    assert company() != 201, "Professional allows one company"
    biz = trial_customer(app, planCode="business")
    assert biz.post("/workspaces", {"name": f"Biz {uniq()}", "timezone": "UTC", "currency": "USD"}).status == 201
    # editing the plan afterwards never changes a trial that is already running
    query("UPDATE subscription_plans SET limits = jsonb_set(limits, '{maxActiveRenewals}', '1') WHERE code = 'starter'")
    try:
        assert starter.get(f"/workspaces/{starter.personal_id}/entitlements").data["limits"]["maxActiveRenewals"] == 15
    finally:
        query("UPDATE subscription_plans SET limits = jsonb_set(limits, '{maxActiveRenewals}', '15') WHERE code = 'starter'")


# ------------------------------------------------------------------ 8: remaining days and the three-day warning
def test_remaining_days_and_warning(app):
    c = trial_customer(app, planCode="professional")
    trial = lambda: c.get("/subscriptions/me").data["subscription"]["trial"]  # noqa: E731
    assert trial()["remainingDays"] == 14 and trial()["warning"] is False
    set_trial_end(c, timedelta(days=10, hours=-1))
    assert trial()["remainingDays"] == 10 and trial()["warning"] is False
    set_trial_end(c, timedelta(days=2, hours=3))
    assert trial()["remainingDays"] == 3 and trial()["warning"] is True
    set_trial_end(c, timedelta(hours=2))
    assert trial()["remainingDays"] == 1, "part of a day counts as a day"
    set_trial_end(c, timedelta(minutes=-1))
    t = trial()
    assert t["remainingDays"] == 0 and t["ended"] is True and t["status"] == "expired"


# ------------------------------------------------------------------ 9-10: reminders are planned once, only the useful ones, and sent once
def planned(c):
    return [(r["kind"], r["days_offset"], r["channel"]) for r in query("SELECT kind, days_offset, channel FROM trial_notifications WHERE subscription_id = $1 ORDER BY kind, days_offset, channel", [sub_of(c)["id"]]).rows]


def test_reminders_are_scheduled_for_the_trial_length_without_duplicates(app):
    c = trial_customer(app, planCode="professional")  # 14 days, plan includes browser alerts
    rows = planned(c)
    for d in (7, 3, 1):
        for ch in ("email", "in_app", "push"):
            assert ("before_expiry", d, ch) in rows
    assert ("on_expiry", 0, "email") in rows and ("after_expiry", 3, "email") in rows
    n = len(rows)
    assert trial_service.plan_missing_notifications() >= 0
    assert len(planned(c)) == n, "planning again adds nothing"
    # a Starter trial has no browser alerts, and a 7-day trial gets no reminder dated before it started
    s = trial_customer(app, planCode="starter")
    assert not any(ch == "push" for _k, _d, ch in planned(s))
    assert ("before_expiry", 7, "email") not in planned(s) and ("before_expiry", 3, "email") in planned(s)
    # a trial shorter than a reminder interval only gets the reminders that are still useful
    query("UPDATE subscription_plans SET trial_days = 2 WHERE code = 'starter'")
    short = trial_customer(app, planCode="starter")
    kinds = {(k, d) for k, d, _ch in planned(short)}
    assert ("before_expiry", 1) in kinds and ("before_expiry", 3) not in kinds and ("before_expiry", 7) not in kinds and ("on_expiry", 0) in kinds


def test_a_due_reminder_is_emailed_once_and_recorded(app):
    c = trial_customer(app, planCode="professional")
    sid = sub_of(c)["id"]
    query("UPDATE trial_notifications SET scheduled_for = now() - interval '1 minute' WHERE subscription_id = $1 AND kind = 'before_expiry' AND days_offset = 3", [sid])
    before = len([m for m in outbox if m["to"] == c.email and "ends in 3 days" in m["subject"]])
    out = trial_service.dispatch_notifications()
    assert out["sent"] >= 2  # email + in-app (the browser alert is skipped: no browser registered)
    assert len([m for m in outbox if m["to"] == c.email and "ends in 3 days" in m["subject"]]) == before + 1
    again = trial_service.dispatch_notifications()
    assert len([m for m in outbox if m["to"] == c.email and "ends in 3 days" in m["subject"]]) == before + 1, "the same reminder is never sent twice"
    row = query("SELECT * FROM trial_notifications WHERE subscription_id = $1 AND kind = 'before_expiry' AND days_offset = 3 AND channel = 'email'", [sid]).rows[0]
    assert row["status"] == "sent" and row["sent_at"] is not None and row["recipient"] == c.email and row["scheduled_for"] is not None
    assert query("SELECT status FROM trial_notifications WHERE subscription_id = $1 AND kind = 'before_expiry' AND days_offset = 3 AND channel = 'push'", [sid]).rows[0]["status"] == "skipped"
    # the in-app copy reaches the customer and can be dismissed
    notices = c.get("/subscriptions/me").data["notices"]
    assert any("3 days" in n["title"] for n in notices)
    assert c.post("/subscriptions/me/notices/read").status == 200 and c.get("/subscriptions/me").data["notices"] == []
    del again


def test_browser_alert_goes_out_when_a_browser_is_registered(app):
    c = trial_customer(app, planCode="professional")
    assert c.post("/devices", {"platform": "web", "token": "w" * 40}).status in (200, 201)
    query("UPDATE trial_notifications SET scheduled_for = now() - interval '1 minute' WHERE subscription_id = $1 AND kind = 'before_expiry' AND days_offset = 1", [sub_of(c)["id"]])
    trial_service.dispatch_notifications()
    alerts = c.get("/notifications/alerts?after=0").data["items"]
    assert any("1 day" in a["title"] for a in alerts)


def test_failed_delivery_is_retried_safely(app, monkeypatch):
    c = trial_customer(app, planCode="professional")
    sid = sub_of(c)["id"]
    query("UPDATE trial_notifications SET scheduled_for = now() - interval '1 minute' WHERE subscription_id = $1 AND kind = 'on_expiry' AND channel = 'email'", [sid])
    calls = []

    def boom(**kw):
        calls.append(kw)
        raise RuntimeError("smtp down")
    monkeypatch.setattr(trial_service, "send_mail", boom)
    out = trial_service.dispatch_notifications()
    assert out["retry"] >= 1
    row = query("SELECT * FROM trial_notifications WHERE subscription_id = $1 AND kind = 'on_expiry' AND channel = 'email'", [sid]).rows[0]
    assert row["status"] == "pending" and row["attempts"] == 1 and "smtp down" in row["last_error"] and row["next_attempt_at"] > datetime.now(timezone.utc)
    assert trial_service.dispatch_notifications()["sent"] == 0 and len(calls) == 1, "not retried before its back-off time"
    monkeypatch.undo()
    query("UPDATE trial_notifications SET next_attempt_at = now() - interval '1 second' WHERE id = $1", [row["id"]])
    trial_service.dispatch_notifications()
    assert query("SELECT status FROM trial_notifications WHERE id = $1", [row["id"]]).rows[0]["status"] == "sent"
    # after the last attempt a row ends as failed, and an operator can queue it again
    query("UPDATE trial_notifications SET status = 'failed', attempts = 5 WHERE id = $1", [row["id"]])
    op = new_operator(app)
    assert op.post(f"{B}/subscriptions/{sid}/trial/retry-notifications").data["retried"] == 1
    assert query("SELECT status, attempts FROM trial_notifications WHERE id = $1", [row["id"]]).rows[0]["status"] == "pending"


# ------------------------------------------------------------------ 11-13: converting to a paid subscription
def test_upgrade_during_the_trial_activates_the_paid_plan_only_after_verified_payment(app):
    c = trial_customer(app, planCode="starter")
    sid = sub_of(c)["id"]
    assert fake.order_calls >= 0
    # a customer sees the country price before paying
    quote = c.get("/subscriptions/me").data["subscription"]["trial"]
    assert quote["currency"] == "INR" and quote["totalMinor"] == 14900 and quote["priceIsCurrent"] is True
    order, payment, verify = checkout_and_pay(c, plan="professional", interval="month")
    assert order.data["currency"] == "INR" and order.data["amount"] == 39900
    assert verify.status == 200 and verify.data["status"] == "paid"
    s = sub_of(c)
    assert s["id"] == sid and s["status"] == "active" and s["billing_model"] == "fixed_term"
    assert s["trial_converted_at"] is not None and s["paid_started_at"] is not None and s["paid_ends_at"] is not None and s["current_period_end"] == s["paid_ends_at"]
    assert query("SELECT plan_id FROM subscriptions WHERE id = $1", [sid]).rows[0]["plan_id"] != s["trial_plan_id"]
    tx = query("SELECT * FROM subscription_transactions WHERE user_id = $1", [s["user_id"]]).rows
    assert len(tx) == 1 and tx[0]["type"] == "trial_conversion" and tx[0]["status"] == "paid"
    # paid subscribers see no trial section, and the remaining reminders are stopped
    me = c.get("/subscriptions/me").data["subscription"]
    assert me["trial"] is None and me["status"] == "active" and me["billingModel"] == "fixed_term"
    states = {r["status"] for r in query("SELECT status FROM trial_notifications WHERE subscription_id = $1 AND kind <> 'converted'", [sid]).rows}
    assert states <= {"cancelled", "sent", "skipped"} and "pending" not in states
    assert [n["kind"] for n in c.get("/subscriptions/me").data["notices"]] == ["converted"]
    assert last_mail(c.email, "Payment receipt") is not None
    query("UPDATE trial_notifications SET scheduled_for = now() - interval '1 minute' WHERE subscription_id = $1", [sid])
    sent_before = len([m for m in outbox if m["to"] == c.email])
    trial_service.dispatch_notifications()
    assert len([m for m in outbox if m["to"] == c.email]) == sent_before, "no trial reminder is sent after payment"
    # verifying the same payment twice changes nothing
    assert c.post("/subscriptions/me/verify", proof_for(payment)).status == 200
    assert query("SELECT count(*) AS n FROM subscription_events WHERE subscription_id = $1 AND type = 'trial_converted'", [sid]).rows[0]["n"] == 1


def test_failed_payment_keeps_the_trial_and_allows_a_retry(app):
    c = trial_customer(app, planCode="starter")
    order, payment, verify = checkout_and_pay(c, plan="starter", interval="month", status="failed")
    assert verify.status == 402 and verify.code == "PAYMENT_FAILED"
    s = sub_of(c)
    assert s["status"] == "trialing" and s["billing_model"] == "trial" and s["trial_converted_at"] is None and s["paid_started_at"] is None
    assert c.get("/subscriptions/me").data["subscription"]["trial"]["remainingDays"] == 7
    # retry on the same order
    retry = fake.pay(order.data["orderId"])
    assert c.post("/subscriptions/me/verify", proof_for(retry)).data["status"] == "paid"
    assert sub_of(c)["status"] == "active"


def test_payment_after_the_trial_expired_activates_the_subscription(app):
    c = trial_customer(app, planCode="starter")
    set_trial_end(c, timedelta(hours=-1))
    assert run_lifecycle()["trialsExpired"] >= 1
    assert sub_of(c)["status"] == "expired"
    assert c.get("/subscriptions/me").status == 200, "an expired trial can still open its subscription page"
    ws = c.personal_id
    assert c.post(f"/workspaces/{ws}/categories", {"name": "Blocked"}).status == 402
    assert c.get(f"/workspaces/{ws}/categories").status == 200, "data stays readable"
    _order, _payment, verify = checkout_and_pay(c, plan="starter", interval="year")
    assert verify.data["status"] == "paid"
    assert sub_of(c)["status"] == "active"
    assert c.post(f"/workspaces/{ws}/categories", {"name": f"Allowed {uniq()}"}).status == 201


# ------------------------------------------------------------------ 14-15: expiry, grace period and the configured policy
def test_expiry_job_is_idempotent_and_never_deletes_anything(app):
    c = trial_customer(app, planCode="starter")
    c.post(f"/workspaces/{c.personal_id}/categories", {"name": f"Keep {uniq()}"})
    set_trial_end(c, timedelta(hours=-1))
    first = run_lifecycle()
    second = run_lifecycle()
    assert first["trialsExpired"] >= 1 and second["trialsExpired"] == 0
    assert sub_of(c)["status"] == "expired"
    assert query("SELECT count(*) AS n FROM users WHERE email = $1", [c.email]).rows[0]["n"] == 1
    assert query("SELECT count(*) AS n FROM categories WHERE workspace_id = $1", [c.personal_id]).rows[0]["n"] == 1
    assert query("SELECT count(*) AS n FROM subscription_events WHERE subscription_id = $1 AND type = 'trial_expired'", [sub_of(c)["id"]]).rows[0]["n"] == 1
    # a stored 'expired' status stays closed even if the date were changed behind the app's back
    query("UPDATE subscriptions SET trial_ends_at = now() + interval '30 days', current_period_end = now() + interval '30 days' WHERE id = $1", [sub_of(c)["id"]])
    assert c.post(f"/workspaces/{c.personal_id}/categories", {"name": "Still blocked"}).status == 402


def test_grace_period_then_the_configured_policy(app):
    op = new_operator(app)
    base = {"graceDays": 3, "expiryReminderDays": [7, 1], "pendingRegistrationHours": 24, "unsupportedCountryBehavior": "fallback"}
    assert op.put(f"{B}/settings", {**base, "trialGraceDays": 2, "trialAfterGrace": "suspended"}).status == 200
    c = trial_customer(app, planCode="starter")
    set_trial_end(c, timedelta(hours=-1))
    assert run_lifecycle()["trialsGrace"] >= 1
    assert sub_of(c)["status"] == "grace_period"
    me = c.get("/subscriptions/me").data["subscription"]
    assert me["status"] == "grace_period" and me["accessMode"] == "grace"
    assert c.post(f"/workspaces/{c.personal_id}/categories", {"name": f"Grace {uniq()}"}).status == 201, "full access during the grace period"
    set_trial_end(c, timedelta(days=-3))
    assert run_lifecycle()["trialsExpired"] >= 1
    assert sub_of(c)["status"] == "suspended", "the policy says suspended after the grace period"
    assert c.post(f"/workspaces/{c.personal_id}/categories", {"name": "Closed"}).status == 402
    _o, _p, verify = checkout_and_pay(c, plan="starter", interval="month")
    assert verify.data["status"] == "paid" and sub_of(c)["status"] == "active", "a policy suspension can still be lifted by paying"
    # grace off: straight to expired
    assert op.put(f"{B}/settings", {**base, "trialGraceDays": 0, "trialAfterGrace": "expired"}).status == 200
    d = trial_customer(app, planCode="starter")
    set_trial_end(d, timedelta(hours=-1))
    run_lifecycle()
    assert sub_of(d)["status"] == "expired"


def test_status_transitions_are_validated_in_the_app_and_the_database(app):
    with pytest.raises(Exception):
        trial_service.assert_transition("cancelled", "trialing")
    with pytest.raises(Exception):
        trial_service.assert_transition("pending", "expired")
    trial_service.assert_transition("trialing", "grace_period")
    c = trial_customer(app, planCode="starter")
    sid = sub_of(c)["id"]
    with pytest.raises(Exception):
        query("UPDATE subscriptions SET status = 'pending' WHERE id = $1", [sid])  # a started trial cannot go back
    query("UPDATE subscriptions SET status = 'cancelled', admin_hold = true WHERE id = $1", [sid])
    with pytest.raises(Exception):
        query("UPDATE subscriptions SET status = 'trialing' WHERE id = $1", [sid])  # cancelled stays cancelled
    with pytest.raises(Exception):
        query("UPDATE subscriptions SET status = 'active', billing_model = 'fixed_term' WHERE id = $1", [sid])  # a hold is not lifted by turning the row paid


# ------------------------------------------------------------------ 16: one trial per customer
def test_a_second_trial_for_the_same_customer_is_refused(app):
    c = trial_customer(app, planCode="starter")
    again = register_trial(Client(app), email=c.email)
    assert again.status == 409 and again.code == "EMAIL_EXISTS"
    local, domain = c.email.split("@")
    alias = register_trial(Client(app), email=f"{local}+second@{domain}")
    assert alias.status == 409 and alias.code == "TRIAL_ALREADY_USED" and "Subscribe" in alias.error["message"]
    # the paid flow is still open to them
    assert start_registration(Client(app), email=f"{local}+paid@{domain}").status == 201
    # Gmail ignores dots and +tags, so those variants are the same mailbox
    g = Client(app)
    gmail = f"first.last{uniq()}@gmail.com"
    assert register_trial(g, email=gmail).status == 201
    assert g.post("/auth/verify-email", {"token": token_in(last_mail(gmail, "Verify your email"))}).status == 200
    user, host = gmail.split("@")
    dotted = user[:2] + "." + user[2:] if "." not in user[:3] else user.replace(".", "")
    assert register_trial(Client(app), email=f"{dotted.replace('..', '.')}+x@{host}").code == "TRIAL_ALREADY_USED"
    # deleting and recreating records does not reset the history
    with pytest.raises(Exception):
        query("DELETE FROM trial_history WHERE user_id = $1", [sub_of(c)["user_id"]])


def test_a_lost_race_for_the_same_mailbox_never_starts_a_second_trial(app):
    other = trial_customer(app)
    a = Client(app)
    r = register_trial(a)
    # a trial for this mailbox was claimed by someone else between registration and verification
    query("INSERT INTO trial_history(normalized_email, user_id, trial_days) VALUES (normalize_email($1), $2, 7)", [r.data["email"], sub_of(other)["user_id"]])
    assert a.post("/auth/verify-email", {"token": token_in(last_mail(r.data["email"], "Verify your email"))}).status == 200
    s = query("SELECT * FROM subscriptions WHERE user_id = (SELECT id FROM users WHERE email = $1)", [r.data["email"]]).rows[0]
    assert s["status"] == "cancelled" and s["trial_started_at"] is None and "already used" in s["hold_reason"]
    login = a.post("/auth/login", {"email": r.data["email"], "password": PASSWORD})
    a.csrf = login.data["csrfToken"]
    me = a.get("/subscriptions/me").data["subscription"]
    assert me["trial"]["unavailable"] is True and me["accessMode"] == "restricted"


# ------------------------------------------------------------------ 17: operator extension, suspension and cancellation
def test_operator_extends_a_trial_with_a_reason_and_it_is_audited(app):
    op = new_operator(app)
    c = trial_customer(app, planCode="starter")
    sid = sub_of(c)["id"]
    set_trial_end(c, timedelta(hours=-1))
    run_lifecycle()
    assert sub_of(c)["status"] == "expired"
    assert op.post(f"{B}/subscriptions/{sid}/trial/extend", {"days": 5, "reason": "x"}).status == 400, "a reason is mandatory"
    assert op.post(f"{B}/subscriptions/{sid}/trial/extend", {"days": 0, "reason": "Customer asked for more time"}).status == 400
    r = op.post(f"{B}/subscriptions/{sid}/trial/extend", {"days": 5, "reason": "Customer asked for more time"})
    assert r.status == 200 and r.data["status"] == "trialing"
    s = sub_of(c)
    assert s["status"] == "trialing" and s["trial_extended_days"] == 5
    assert timedelta(days=4, hours=23) < s["trial_ends_at"] - datetime.now(timezone.utc) <= timedelta(days=5)
    assert c.post(f"/workspaces/{c.personal_id}/categories", {"name": f"Again {uniq()}"}).status == 201, "access is back"
    ext = query("SELECT * FROM trial_extensions WHERE subscription_id = $1", [sid]).rows
    assert len(ext) == 1 and ext[0]["reason"] == "Customer asked for more time" and str(ext[0]["operator_id"]) == str(op.id)
    log = query("SELECT * FROM audit_logs WHERE action = 'platform.trial_extended' AND entity_id = $1", [str(sid)]).rows
    assert len(log) == 1 and str(log[0]["actor_operator_id"]) == str(op.id) and log[0]["metadata"]["reason"] == "Customer asked for more time"
    # the extended end gets its own reminders; the old ones are cancelled
    assert query("SELECT count(*) AS n FROM trial_notifications WHERE subscription_id = $1 AND trial_end = $2 AND status = 'pending'", [sid, s["trial_ends_at"]]).rows[0]["n"] > 0
    # a customer cannot extend their own trial
    assert c.post(f"{B}/subscriptions/{sid}/trial/extend", {"days": 5, "reason": "Please give me more"}).status in (401, 403, 404)


def test_operator_suspends_resumes_and_cancels_with_a_reason(app):
    op = new_operator(app)
    c = trial_customer(app, planCode="starter")
    sid = sub_of(c)["id"]
    assert op.post(f"{B}/subscriptions/{sid}/trial/hold", {"action": "suspend", "reason": "ab"}).status == 400
    assert op.post(f"{B}/subscriptions/{sid}/trial/hold", {"action": "suspend", "reason": "Suspected misuse"}).status == 200
    assert sub_of(c)["status"] == "suspended" and sub_of(c)["admin_hold"] is True
    assert c.post(f"/workspaces/{c.personal_id}/categories", {"name": "Held"}).status == 402
    held = c.post("/subscriptions/me/checkout", {"planCode": "starter", "interval": "month", "countryCode": "IN"})
    assert held.status == 403 and held.code == "SUBSCRIPTION_ON_HOLD", "a payment cannot lift an operator hold"
    assert op.post(f"{B}/subscriptions/{sid}/trial/extend", {"days": 3, "reason": "Trying to extend"}).code == "TRIAL_ON_HOLD"
    assert op.post(f"{B}/subscriptions/{sid}/trial/hold", {"action": "resume", "reason": "Checked, all fine"}).data["status"] == "trialing"
    assert sub_of(c)["admin_hold"] is False
    assert op.post(f"{B}/subscriptions/{sid}/trial/hold", {"action": "cancel", "reason": "Requested by the customer"}).data["status"] == "cancelled"
    assert op.post(f"{B}/subscriptions/{sid}/trial/hold", {"action": "resume", "reason": "Try to resume"}).status == 409
    actions = {r["action"] for r in query("SELECT action FROM audit_logs WHERE entity_id = $1 AND actor_operator_id IS NOT NULL", [str(sid)]).rows}
    assert {"platform.trial_suspend", "platform.trial_resume", "platform.trial_cancel"} <= actions


def test_a_cancelled_trial_can_be_opened_for_payment_by_an_operator(app):
    op = new_operator(app)
    c = trial_customer(app, planCode="starter")
    hold = f"{B}/subscriptions/{sub_of(c)['id']}/trial/hold"
    assert op.post(hold, {"action": "allow_upgrade", "reason": "Not cancelled yet"}).status == 409
    assert op.post(hold, {"action": "cancel", "reason": "Cancelled by mistake"}).status == 200
    order = {"planCode": "starter", "interval": "month", "countryCode": sub_of(c)["country_code"]}
    assert c.post("/subscriptions/me/checkout", order).code == "SUBSCRIPTION_ON_HOLD"
    r = op.post(hold, {"action": "allow_upgrade", "reason": "Customer wants to continue"})
    assert r.status == 200, r.body
    assert (sub_of(c)["status"], sub_of(c)["admin_hold"]) == ("cancelled", False), "no access before paying"
    _, _, paid = checkout_and_pay(c, plan="starter")
    assert paid.status == 200, paid.body
    assert (sub_of(c)["status"], sub_of(c)["billing_model"]) == ("active", "fixed_term")


def test_a_payment_that_arrives_while_the_trial_is_on_hold_is_recorded_not_applied(app):
    op = new_operator(app)
    c = trial_customer(app, planCode="starter")
    order = c.post("/subscriptions/me/checkout", {"planCode": "starter", "interval": "month", "countryCode": "IN"})
    op.post(f"{B}/subscriptions/{sub_of(c)['id']}/trial/hold", {"action": "suspend", "reason": "Fraud review"})
    payment = fake.pay(order.data["orderId"])
    assert c.post("/subscriptions/me/verify", proof_for(payment)).status == 200
    s = sub_of(c)
    assert s["billing_model"] == "trial" and s["status"] == "suspended" and s["trial_converted_at"] is None
    tx = query("SELECT * FROM subscription_transactions WHERE user_id = $1", [s["user_id"]]).rows[0]
    assert tx["status"] == "paid" and "on hold" in tx["failure_reason"]


# ------------------------------------------------------------------ 18: country pricing is preserved
def test_country_and_currency_are_kept_from_the_pricing_page_to_the_upgrade(app):
    c = trial_customer(app, planCode="starter", countryCode="US")
    s = sub_of(c)
    assert (s["country_code"], s["currency_code"], s["amount_minor"], s["billing_interval"]) == ("US", "USD", 299, "month")
    assert query("SELECT currency_code FROM plan_prices WHERE id = $1", [s["price_id"]]).rows[0]["currency_code"] == "USD"
    assert c.get("/subscriptions/me").data["subscription"]["trial"]["currency"] == "USD"
    order = c.post("/subscriptions/me/checkout", {"planCode": "starter", "interval": "month"})
    assert order.data["currency"] == "USD" and order.data["amount"] == 299, "the upgrade is priced in the trial's country without being told"
    wrong = register_trial(Client(app), countryCode="US", expectedTotalMinor=1, expectedCurrency="USD")
    assert wrong.status == 409 and wrong.code == "PRICE_CHANGED"
    yearly = trial_customer(app, planCode="professional", interval="year", countryCode="GB")
    assert (sub_of(yearly)["currency_code"], sub_of(yearly)["billing_interval"]) == ("GBP", "year")


# ------------------------------------------------------------------ 12/19-20: operator dashboard, filters, plan settings, history
def test_operator_trial_dashboard_filters_and_details(app):
    op = new_operator(app)
    c = trial_customer(app, planCode="professional", countryCode="IN")
    converted = trial_customer(app, planCode="starter")
    checkout_and_pay(converted, plan="starter", interval="month")
    expired = trial_customer(app, planCode="starter")
    set_trial_end(expired, timedelta(hours=-1))
    run_lifecycle()
    soon = trial_customer(app, planCode="starter")
    set_trial_end(soon, timedelta(days=2))
    s = op.get(f"{B}/trials/summary").data
    assert s["total"] >= 4 and s["active"] >= 2 and s["converted"] >= 1 and s["expired"] >= 1 and s["expiringSoon"] >= 1
    assert s["conversionRatePercent"] is not None and 0 < s["conversionRatePercent"] <= 100
    ids = lambda r: {i["email"] for i in r.data}  # noqa: E731
    assert c.email in ids(op.get(f"{B}/trials?status=trialing&q={c.email}"))
    assert converted.email in ids(op.get(f"{B}/trials?status=converted&q={converted.email}"))
    assert expired.email in ids(op.get(f"{B}/trials?status=expired&q={expired.email}"))
    assert c.email not in ids(op.get(f"{B}/trials?status=expired&q={c.email}"))
    plan_id = query("SELECT id FROM subscription_plans WHERE code = 'professional'").rows[0]["id"]
    assert c.email in ids(op.get(f"{B}/trials?planId={plan_id}&country=IN&q={c.email}"))
    today = datetime.now(timezone.utc).date().isoformat()
    assert c.email in ids(op.get(f"{B}/trials?registeredFrom={today}&registeredTo={today}&expiresFrom={today}&q={c.email}"))
    assert c.email not in ids(op.get(f"{B}/trials?registeredTo=2000-01-01&q={c.email}"))
    assert op.get(f"{B}/trials?status=bogus").status == 400
    row = next(i for i in op.get(f"{B}/trials?q={soon.email}").data)
    assert row["remainingDays"] == 2 and row["trialDays"] == 7
    # details: notification history, payments, conversion
    d = op.get(f"{B}/subscriptions/{sub_of(converted)['id']}").data
    assert d["trial"]["convertedAt"] is not None and d["trial"]["isTrial"] is False and len(d["transactions"]) == 1
    assert any(n["channel"] == "email" and n["recipient"] == converted.email for n in d["trial"]["notifications"])
    assert op.get(f"{B}/subscriptions?model=trial&status=trialing").status == 200
    # a customer (not an operator) cannot read any of it
    assert c.get(f"{B}/trials/summary").status in (401, 403, 404)


def test_trial_settings_per_plan_do_not_change_trials_already_running(app):
    op = new_operator(app)
    c = trial_customer(app, planCode="starter")
    plan_id = query("SELECT id FROM subscription_plans WHERE code = 'starter'").rows[0]["id"]
    r = op.patch(f"{B}/plans/{plan_id}", {"trialEnabled": True, "trialDays": 21})
    assert r.status == 200 and r.data["trialEnabled"] is True and r.data["trialDays"] == 21 and r.data["trialCountries"] is None
    assert op.patch(f"{B}/plans/{plan_id}", {"trialDays": 0}).status == 400
    assert op.patch(f"{B}/plans/{plan_id}", {"trialCountries": ["IN", "US"]}).data["trialCountries"] == ["IN", "US"]
    assert op.patch(f"{B}/plans/{plan_id}", {"trialCountries": None}).data["trialCountries"] is None
    # the running trial keeps the 7 days it was promised
    s = sub_of(c)
    assert s["trial_days_snapshot"] == 7 and s["trial_ends_at"] - s["trial_started_at"] == timedelta(days=7)
    assert c.get("/subscriptions/me").data["subscription"]["trial"]["daysTotal"] == 7
    # new sign-ups get the new length
    n = trial_customer(app, planCode="starter")
    assert sub_of(n)["trial_days_snapshot"] == 21
    # disabling the trial switches the offer off and the paid flow remains
    assert op.patch(f"{B}/plans/{plan_id}", {"trialEnabled": False}).data["trialEnabled"] is False
    assert register_trial(Client(app), planCode="starter").code == "TRIAL_NOT_AVAILABLE"
    assert op.get(f"{B}/plans/{plan_id}").data["trialDays"] == 21
    log = query("SELECT metadata FROM audit_logs WHERE action = 'platform.plan_updated' AND entity_id = $1 ORDER BY id DESC LIMIT 1", [str(plan_id)]).rows[0]["metadata"]
    assert log["before"]["trial"]["enabled"] is True and log["after"]["trial"]["enabled"] is False
