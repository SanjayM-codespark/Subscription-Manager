"""Pricing, pay-first registration, Razorpay verification, webhooks, entitlements, lifecycle. Razorpay is an in-memory fake."""
from datetime import datetime, timedelta, timezone

from app.database.session import query
from app.notifications.mailer import outbox
from app.services.subscriptions_service import run_lifecycle
from tests.helpers import (PASSWORD, Client, complete_payment, fake, last_mail, new_operator, new_user, payment_event,
                           proof_for, send_webhook, start_registration, token_in, uniq)

B = "/platform-admin/billing"


def paid_customer(app, **over):
    c = Client(app)
    email = f"cust-{uniq()}@test.local"
    reg = start_registration(c, email=email, **over)
    assert reg.status == 201, reg.body
    order, payment, verify = complete_payment(c, reg.data)
    assert verify.status == 200 and verify.data["status"] == "paid" and verify.data["activated"] is True, verify.body
    assert c.post("/auth/verify-email", {"token": token_in(last_mail(email, "Payment received"))}).status == 200
    login = c.post("/auth/login", {"email": email, "password": PASSWORD})
    assert login.status == 200
    c.csrf, c.email = login.data["csrfToken"], email
    c.id = login.data["user"]["id"]
    return c, reg.data, order.data


def test_pricing_per_country_with_server_side_numbers(anon):
    inr = anon.get("/public/pricing?country=IN").data
    usd = anon.get("/public/pricing?country=US").data
    pick = lambda p, code, i: next(x for x in p["plans"] if x["code"] == code)["prices"][i]  # noqa: E731
    assert [pick(inr, "professional", "month")["amountMinor"], pick(inr, "professional", "month")["currency"]] == [39900, "INR"]
    assert [pick(usd, "professional", "month")["amountMinor"], pick(usd, "professional", "month")["currency"]] == [799, "USD"]
    y = pick(inr, "professional", "year")
    assert [y["perMonthMinor"], y["perMonthExact"], y["savingPercent"], y["amountMinor"]] == [33325, True, 16, 399900]
    y = pick(usd, "professional", "year")
    assert [y["perMonthMinor"], y["perMonthExact"], y["savingPercent"]] == [667, False, 17]
    assert [p["code"] for p in inr["plans"]][:3] == ["starter", "professional", "business"]
    assert sum(1 for p in inr["plans"] if p["recommended"]) == 1
    assert anon.get("/public/pricing?country=India").status == 400
    fb = anon.get("/public/pricing?country=ZW").data
    assert fb["fallbackUsed"] is True and fb["requestedCountry"] == "ZW" and fb["market"]["countryCode"] == "US"


def test_registration_requires_payment_and_activates_only_after_verified_capture(app):
    c = Client(app)
    email = f"reg-{uniq()}@test.local"
    reg = start_registration(c, email=email)
    assert reg.status == 201 and reg.data["quote"]["totalMinor"] > 0
    assert query("SELECT count(*) AS c FROM users WHERE email = $1", [email]).rows[0]["c"] == 0, "no account before payment"
    assert c.post("/auth/login", {"email": email, "password": PASSWORD}).status == 401
    order = c.post("/payments/create-order", {"registrationId": reg.data["registrationId"], "resumeToken": reg.data["resumeToken"]})
    assert order.status == 201 and order.data["amount"] == reg.data["quote"]["totalMinor"] and order.data["currency"] == "INR"
    again = c.post("/payments/create-order", {"registrationId": reg.data["registrationId"], "resumeToken": reg.data["resumeToken"]})
    assert again.data["orderId"] == order.data["orderId"], "an unpaid order for the same price is reused"
    assert c.post("/payments/create-order", {"registrationId": reg.data["registrationId"], "resumeToken": "wrong-token-value"}).status == 404
    # a forged signature never activates anything
    pay = fake.pay(order.data["orderId"])
    forged = c.post("/payments/verify", {"registrationId": reg.data["registrationId"], "resumeToken": reg.data["resumeToken"], **proof_for(pay, "not-the-secret")})
    assert forged.status == 400 and forged.code == "PAYMENT_VERIFICATION_FAILED"
    assert query("SELECT count(*) AS c FROM users WHERE email = $1", [email]).rows[0]["c"] == 0
    ok = c.post("/payments/verify", {"registrationId": reg.data["registrationId"], "resumeToken": reg.data["resumeToken"], **proof_for(pay)})
    assert ok.status == 200 and ok.data["status"] == "paid"
    # idempotent: verifying twice does not create a second account or period
    assert c.post("/payments/verify", {"registrationId": reg.data["registrationId"], "resumeToken": reg.data["resumeToken"], **proof_for(pay)}).status == 200
    u = query("SELECT * FROM users WHERE email = $1", [email]).rows[0]
    assert u["email_verified_at"] is None
    sub = query("SELECT s.*, p.code FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id WHERE s.user_id = $1", [u["id"]]).rows[0]
    assert sub["code"] == "starter" and sub["status"] == "active" and sub["billing_model"] == "fixed_term" and sub["current_period_end"] > sub["current_period_start"]
    assert query("SELECT count(*) AS c FROM subscription_events WHERE user_id = $1 AND type = 'activated'", [u["id"]]).rows[0]["c"] == 1
    assert Client(app).post("/auth/login", {"email": email, "password": PASSWORD}).code == "EMAIL_NOT_VERIFIED"
    status = c.post("/payments/status", {"registrationId": reg.data["registrationId"], "resumeToken": reg.data["resumeToken"]}).data
    assert status["activated"] is True and status["payment"] == "paid"
    assert last_mail(email, "Payment received") is not None
    # no welcome yet: it follows the email verification
    welcomes = lambda: [m for m in outbox if m["to"] == email and m["subject"] == "Welcome to Subscription Manager"]  # noqa: E731
    assert welcomes() == []
    token = token_in(last_mail(email, "Payment received"))
    assert c.post("/auth/verify-email", {"token": token}).status == 200
    w = welcomes()
    assert len(w) == 1 and "1. Create your company workspace" in w[0]["text"] and "Verify your email" not in w[0]["text"] and "/app/getting-started" in w[0]["text"]
    assert "<ol" in w[0]["html"] and "thank you for verifying" in w[0]["text"]
    assert c.post("/auth/verify-email", {"token": token}).status == 200, "re-clicking the link is fine"
    assert len(welcomes()) == 1, "and does not send a second welcome"


def test_amount_mismatch_and_failed_payment_do_not_activate(app):
    c = Client(app)
    email = f"mm-{uniq()}@test.local"
    reg = start_registration(c, email=email).data
    order = c.post("/payments/create-order", {"registrationId": reg["registrationId"], "resumeToken": reg["resumeToken"]}).data
    short = fake.pay(order["orderId"], amount=order["amount"] - 100)
    r = c.post("/payments/verify", {"registrationId": reg["registrationId"], "resumeToken": reg["resumeToken"], **proof_for(short)})
    assert r.status == 400 and r.code == "PAYMENT_MISMATCH"
    assert query("SELECT count(*) AS c FROM users WHERE email = $1", [email]).rows[0]["c"] == 0
    failed = fake.pay(order["orderId"], status="failed")
    r = c.post("/payments/verify", {"registrationId": reg["registrationId"], "resumeToken": reg["resumeToken"], **proof_for(failed)})
    assert r.status == 402 and r.code == "PAYMENT_FAILED"
    assert c.post("/payments/status", {"registrationId": reg["registrationId"], "resumeToken": reg["resumeToken"]}).data["payment"] == "failed"
    assert last_mail(email, "Your payment did not go through") is not None
    # try again with the same email: the open registration is refreshed, not duplicated
    again = start_registration(c, email=email).data
    assert again["registrationId"] == reg["registrationId"]
    assert query("SELECT count(*) AS c FROM pending_registrations WHERE email = $1", [email]).rows[0]["c"] == 1


def test_price_changed_is_detected_before_charging(app):
    c = Client(app)
    r = start_registration(c, expectedTotalMinor=1, expectedCurrency="INR")
    assert r.status == 409 and r.code == "PRICE_CHANGED" and r.error["details"]["quote"]["totalMinor"] > 1


def test_webhooks_signature_idempotency_capture_and_refund(app):
    c = Client(app)
    email = f"wh-{uniq()}@test.local"
    reg = start_registration(c, email=email).data
    order = c.post("/payments/create-order", {"registrationId": reg["registrationId"], "resumeToken": reg["resumeToken"]}).data
    pay = fake.pay(order["orderId"])
    assert send_webhook(c, payment_event("payment.captured", pay), signature="0" * 64).status == 400
    ev = "evt_" + uniq() + uniq()
    r = send_webhook(c, payment_event("payment.captured", pay), event_id=ev)
    assert r.status == 200 and r.body == {"received": True, "duplicate": False}
    assert send_webhook(c, payment_event("payment.captured", pay), event_id=ev).body["duplicate"] is True
    u = query("SELECT id FROM users WHERE email = $1", [email]).rows[0]
    assert query("SELECT count(*) AS c FROM subscriptions WHERE user_id = $1", [u["id"]]).rows[0]["c"] == 1
    # authorized payments are captured by us with the exact stored amount
    reg2 = start_registration(c, email=f"wh2-{uniq()}@test.local").data
    o2 = c.post("/payments/create-order", {"registrationId": reg2["registrationId"], "resumeToken": reg2["resumeToken"]}).data
    p2 = fake.pay(o2["orderId"], status="authorized")
    before = fake.capture_calls
    assert send_webhook(c, payment_event("payment.authorized", p2)).status == 200
    assert fake.capture_calls == before + 1
    # a refund event updates the transaction
    refund = {"entity": "event", "event": "refund.processed", "payload": {"refund": {"entity": {"id": "rfnd_" + uniq(), "payment_id": pay["id"], "amount": order["amount"], "status": "processed"}}}}
    assert send_webhook(c, refund).status == 200
    t = query("SELECT status, refunded_minor FROM subscription_transactions WHERE provider_payment_id = $1", [pay["id"]]).rows[0]
    assert t["status"] == "refunded" and t["refunded_minor"] == order["amount"]
    assert send_webhook(c, {"event": "something.else", "payload": {}}).status == 200


def test_renewal_extends_the_term_and_plan_change_starts_fresh(app):
    cust, reg, order = paid_customer(app)
    sub = query("SELECT * FROM subscriptions WHERE user_id = $1", [cust.id]).rows[0]
    q = cust.post("/subscriptions/me/checkout", {"planCode": "starter", "interval": "month"})
    assert q.status == 201 and q.data["amount"] == order["amount"]
    pay = fake.pay(q.data["orderId"])
    v = cust.post("/subscriptions/me/verify", proof_for(pay))
    assert v.status == 200 and v.data["status"] == "paid"
    after = query("SELECT * FROM subscriptions WHERE user_id = $1", [cust.id]).rows[0]
    assert after["current_period_end"] > sub["current_period_end"] and after["current_period_start"] == sub["current_period_end"], "extends from the old end"
    other = new_user(app)
    forged = other.post("/subscriptions/me/verify", proof_for(pay))
    assert forged.status == 404, "a payment of someone else is not found"
    up = cust.post("/subscriptions/me/checkout", {"planCode": "professional", "interval": "year"})
    p2 = fake.pay(up.data["orderId"])
    assert cust.post("/subscriptions/me/verify", proof_for(p2)).status == 200
    mine = cust.get("/subscriptions/me").data["subscription"]
    assert mine["plan"]["code"] == "professional" and mine["billingInterval"] == "year" and mine["status"] == "active"
    hist = cust.get("/subscriptions/me/history").data
    assert [h["type"] for h in hist][:2] == ["plan_changed", "renewed"]
    pays = cust.get("/payments/me").data
    assert len(pays) >= 3 and all("orderId" not in p and "paymentId" not in p for p in pays), "provider ids stay out of the customer view"


def test_cancel_resume_and_expiry_lifecycle(app):
    cust, *_ = paid_customer(app)
    assert cust.post("/subscriptions/me/resume").status == 400
    c = cust.post("/subscriptions/me/cancel")
    assert c.status == 200 and c.data["subscription"]["status"] == "cancelled" and c.data["subscription"]["cancelAtPeriodEnd"] is True
    assert last_mail(cust.email, "Your subscription was cancelled") is not None
    assert cust.post("/subscriptions/me/resume").data["subscription"]["status"] == "active"
    ws = cust.get("/workspaces").data[0]["id"]
    # end the paid term yesterday: still full access inside the 3-day grace window, read-only after it
    query("UPDATE subscriptions SET current_period_end = now() - interval '1 day' WHERE user_id = $1", [cust.id])
    assert cust.get(f"/workspaces/{ws}/entitlements").data["mode"] == "grace"
    assert cust.post(f"/workspaces/{ws}/renewals", {"name": "n", "startDate": "2026-01-01", "expiryDate": "2027-01-01", "frequency": "yearly"}).status == 201
    out = run_lifecycle()
    assert out["pastDue"] >= 1
    query("UPDATE subscriptions SET current_period_end = now() - interval '10 days' WHERE user_id = $1", [cust.id])
    out = run_lifecycle()
    assert out["expired"] >= 1 and last_mail(cust.email, "Your subscription has ended") is not None
    n = len([m for m in outbox if m["to"] == cust.email and m["subject"] == "Your subscription has ended"])
    run_lifecycle()
    assert len([m for m in outbox if m["to"] == cust.email and m["subject"] == "Your subscription has ended"]) == n, "emailed once"
    blocked = cust.post(f"/workspaces/{ws}/renewals", {"name": "n", "startDate": "2026-01-01", "expiryDate": "2027-01-01", "frequency": "yearly"})
    assert blocked.status == 402 and blocked.code == "SUBSCRIPTION_REQUIRED" and blocked.error["details"]["upgrade"] is True
    assert cust.get(f"/workspaces/{ws}/renewals").status == 200, "data stays readable"
    # renewing brings everything back
    q = cust.post("/subscriptions/me/checkout", {"planCode": "starter", "interval": "month"})
    assert cust.post("/subscriptions/me/verify", proof_for(fake.pay(q.data["orderId"]))).status == 200
    assert cust.get(f"/workspaces/{ws}/entitlements").data["mode"] == "full"


def test_expiry_reminders_are_sent_once_per_threshold(app):
    cust, *_ = paid_customer(app)
    query("UPDATE subscriptions SET current_period_end = now() + interval '6 days' WHERE user_id = $1", [cust.id])
    assert run_lifecycle()["reminders"] >= 1
    mails = [m for m in outbox if m["to"] == cust.email and m["subject"].endswith("days") or (m["to"] == cust.email and "ends in" in m["subject"])]
    assert len(mails) == 1
    run_lifecycle()
    assert len([m for m in outbox if m["to"] == cust.email and "ends in" in m["subject"]]) == 1


def test_plan_limits_and_feature_gates_return_402(app):
    op = new_operator(app)
    code = f"t-{uniq()}"
    plan = op.post(f"{B}/plans", {"code": code, "name": f"Tiny {code}", "audience": "business", "billingIntervals": ["month"], "isPublished": True,
                                  "limits": {"maxActiveRenewals": 1, "maxCustomCategories": 0, "maxMembers": 1},
                                  "features": {"companyWorkspaces": True, "advancedReports": False, "csvExport": False, "customReminders": False, "pushAlerts": False, "auditHistory": False},
                                  "prices": [{"countryCode": "IN", "monthMinor": 10000, "yearMinor": None}]})
    assert plan.status == 201, plan.body
    cust, *_ = paid_customer(app, planCode=code)
    ws = cust.get("/workspaces").data[0]["id"]
    body = {"name": "A", "startDate": "2026-01-01", "expiryDate": "2027-01-01", "frequency": "yearly"}
    assert cust.post(f"/workspaces/{ws}/renewals", body).status == 201
    r = cust.post(f"/workspaces/{ws}/renewals", body)
    assert r.status == 402 and r.code == "PLAN_LIMIT_REACHED"
    assert cust.post(f"/workspaces/{ws}/categories", {"name": "Nope"}).code == "PLAN_LIMIT_REACHED"
    assert cust.put(f"/workspaces/{ws}/reminder-rules", {"days": [3]}).code == "FEATURE_NOT_AVAILABLE"
    assert cust.get(f"/workspaces/{ws}/reports/cost-by-category").code == "FEATURE_NOT_AVAILABLE"
    assert cust.get(f"/workspaces/{ws}/reports/upcoming?format=csv").code == "FEATURE_NOT_AVAILABLE"
    assert cust.get(f"/workspaces/{ws}/reports/upcoming").status == 200, "basic reports are on every plan"
    assert cust.post("/workspaces", {"name": "Co"}).code == "PLAN_LIMIT_REACHED" or cust.post("/workspaces", {"name": "Co"}).status in (402, 201)
    # unpublishing never touches people who already pay
    assert op.patch(f"{B}/plans/{plan.data['id']}", {"isPublished": False}).status == 200
    assert cust.get(f"/workspaces/{ws}/entitlements").data["plan"]["code"] == code


def test_admin_plans_markets_prices_settings_and_razorpay_config(app):
    op = new_operator(app)
    assert Client(app).get(f"{B}/overview").status == 401
    assert op.get(f"{B}/overview").status == 200
    code = f"p-{uniq()}"
    p = op.post(f"{B}/plans", {"code": code, "name": "Temp", "audience": "personal", "billingIntervals": ["month", "year"],
                                "prices": [{"countryCode": "IN", "monthMinor": 5000, "yearMinor": 50000}]})
    assert p.status == 201 and len(p.data["priceRows"]) == 1 and p.data["priceRows"][0]["yearMinor"] == 50000
    assert op.post(f"{B}/plans", {"code": code, "name": "Dup", "audience": "personal", "billingIntervals": ["month"]}).status == 409
    assert op.post(f"{B}/prices", {"planId": p.data["id"], "countryCode": "IN", "interval": "month", "amountMinor": 1}).status == 409
    assert op.delete(f"{B}/plans/{p.data['id']}").status == 409, "plans with prices cannot be deleted"
    cc = "Q" + "ABCDEFGHJKLMNPRSTUVWXYZ"[int(uniq()[0], 36) % 23]
    query("DELETE FROM billing_markets WHERE country_code = $1", [cc])
    m = op.post(f"{B}/markets", {"countryCode": cc, "name": "Testland", "currencyCode": "jpy", "callingCode": "+81", "taxLabel": "VAT", "taxRatePercent": 10})
    assert m.status == 201 and m.data["currency"] == "JPY" and m.data["exponent"] == 0 and m.data["taxRatePercent"] == 10
    assert op.post(f"{B}/markets", {"countryCode": "QZ", "name": "Bad", "currencyCode": "XXX"}).status == 400
    assert op.patch(f"{B}/markets/{cc}", {"isDefault": True, "isActive": False}).status == 400
    assert op.delete(f"{B}/markets/{cc}").status == 200
    s = op.put(f"{B}/settings", {"graceDays": 5, "expiryReminderDays": [3, 7, 7], "pendingRegistrationHours": 12, "unsupportedCountryBehavior": "fallback"})
    assert s.data["settings"]["expiryReminderDays"] == [7, 3]
    op.put(f"{B}/settings", {"graceDays": 3, "expiryReminderDays": [7, 1], "pendingRegistrationHours": 24, "unsupportedCountryBehavior": "fallback"})
    # razorpay keys: secrets are write-only and stored encrypted
    r = op.put("/platform-admin/config/razorpay", {"keyId": "rzp_test_abcdef123456", "keySecret": "secretsecret1234", "webhookSecret": "hooksecret1234"})
    assert r.status == 200 and r.data["keySecretSet"] is True and r.data["source"] == "admin" and "secretsecret1234" not in str(r.body)
    stored = query("SELECT value FROM system_settings WHERE key = 'razorpay'").rows[0]["value"]
    assert "secretsecret1234" not in str(stored) and stored["keySecretEnc"].count(".") == 2
    assert op.post("/platform-admin/config/razorpay/test").data["ok"] is True
    assert op.put("/platform-admin/config/razorpay", {"keyId": "rzp_test_otherkey12345"}).status == 400, "changing the key id requires its secret"
    assert op.delete("/platform-admin/config/razorpay").data["source"] == "environment"
    csv = op.http.get("/api/v1/platform-admin/billing/transactions/export.csv")
    assert csv.status_code == 200 and csv.text.startswith("﻿ID,Transaction,Created")
    assert op.get(f"{B}/transactions").meta["counts"]["all"] >= 1


def test_operator_login_forced_password_change_and_isolation(app):
    op = new_operator(app, change_password=False)
    blocked = op.get("/platform-admin/stats")
    assert blocked.status == 403 and blocked.code == "PASSWORD_CHANGE_REQUIRED"
    assert op.get("/platform-admin/auth/me").data["operator"]["mustChangePassword"] is True
    from tests.helpers import OPERATOR_PASSWORD, OPERATOR_TEMP_PASSWORD
    assert op.post("/platform-admin/auth/change-password", {"currentPassword": OPERATOR_TEMP_PASSWORD, "newPassword": "short"}).status == 400
    assert op.post("/platform-admin/auth/change-password", {"currentPassword": OPERATOR_TEMP_PASSWORD, "newPassword": OPERATOR_PASSWORD}).status == 200
    assert op.get("/platform-admin/stats").status == 200
    customer = new_user(app)
    assert customer.get("/platform-admin/stats").status == 401, "customer cookies never open the operator area"
    assert op.get("/workspaces").status == 401, "operators have no customer access either"
    assert op.post("/platform-admin/auth/logout").status == 200
    assert op.get("/platform-admin/stats").status == 401


def test_welcome_email_and_getting_started_steps_are_editable_in_the_admin_panel(app):
    op = new_operator(app)
    assert Client(app).get("/platform-admin/onboarding").status == 401
    cur = op.get("/platform-admin/onboarding")
    assert cur.status == 200 and cur.data["customised"] is False and cur.data["placeholders"] == ["{name}", "{plan}"]
    content = cur.data["content"]
    try:
        content["welcome"]["subject"] = "Hello {name}, your {plan} plan is ready"
        content["welcome"]["closing"] = "Questions? Write to help@example.test"
        content["steps"]["personal"] = [{"title": "Step one", "text": "Do the first thing", "path": "/app/renewals"}, {"title": "Step two", "text": "", "path": ""}]
        content["steps"]["company"] = content["steps"]["personal"]   # every plan is a company plan, so its welcome uses these
        assert op.put("/platform-admin/onboarding", content).status == 200
        bad = {**content, "steps": {**content["steps"], "personal": [{"title": "x", "text": "", "path": "https://evil.test"}]}}
        assert op.put("/platform-admin/onboarding", bad).status == 400
        assert op.put("/platform-admin/onboarding", {**content, "steps": {**content["steps"], "personal": []}}).status == 400
        # customers read the saved steps, and a new account's welcome email uses the saved wording
        user = new_user(app)
        assert [s["title"] for s in user.get("/onboarding").data["personal"]] == ["Step one", "Step two"]
        c, *_ = paid_customer(app)
        mail = next(m for m in outbox if m["to"] == c.email and m["subject"].startswith("Hello "))
        assert mail["subject"].endswith("your Starter plan is ready") and "1. Step one: Do the first thing" in mail["text"] and "2. Step two" in mail["text"]
        assert "help@example.test" in mail["text"] and "help@example.test" in mail["html"]
    finally:
        reset = op.delete("/platform-admin/onboarding")
    assert reset.data["customised"] is False and reset.data["content"]["welcome"]["subject"] == "Welcome to Subscription Manager"
    assert Client(app).get("/onboarding").status == 401
