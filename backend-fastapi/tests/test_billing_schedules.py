"""Billing schedule: periods, dates, edits, cancellation and open-ended top-up."""
from app.database.session import query
from app.services.billing_schedule_service import periods, refresh_schedules
from tests.test_client_subscriptions import new, setup

TERMS = {"start_date": "2027-01-01", "expiry_date": "2027-12-31", "billing_cycle": "monthly", "cycle_months": None, "billing_mode": "advance",
         "invoice_lead_days": 7, "payment_terms_days": 14, "first_invoice_date": "2026-12-25"}


def rows(**over):
    return periods({**TERMS, **over}, "2026-12-05")


def test_monthly_rental_has_twelve_rows():
    out = rows()
    assert len(out) == 12
    assert (out[0]["period_start"], out[0]["period_end"], out[0]["invoice_date"], out[0]["due_date"]) == ("2027-01-01", "2027-01-31", "2026-12-25", "2027-01-01")
    assert (out[1]["invoice_date"], out[1]["due_date"]) == ("2027-01-25", "2027-02-01")
    assert out[-1]["period_end"] == "2027-12-31"


def test_other_cycles_arrears_and_month_ends():
    assert len(rows(billing_cycle="yearly")) == 1
    assert len(rows(billing_cycle="quarterly")) == 4
    assert len(rows(billing_cycle="custom", cycle_months=5)) == 3
    assert rows(billing_cycle="one_time")[0]["period_end"] == "2027-12-31"
    arrears = rows(billing_mode="arrears", first_invoice_date="2027-02-01")
    assert (arrears[0]["invoice_date"], arrears[0]["due_date"]) == ("2027-02-01", "2027-02-15")
    assert arrears[1]["invoice_date"] == "2027-03-01"
    ends = rows(start_date="2027-01-31", expiry_date="2027-04-30", first_invoice_date="2027-01-24")
    assert [(r["period_start"], r["period_end"]) for r in ends] == [
        ("2027-01-31", "2027-02-28"), ("2027-03-01", "2027-03-30"), ("2027-03-31", "2027-04-30")]


def test_open_ended_is_scheduled_a_year_ahead():
    out = rows(expiry_date=None, start_date="2026-12-01", first_invoice_date="2026-11-24")
    assert out[-1]["period_start"] == "2027-12-01" and len(out) == 13
    assert len(rows(expiry_date=None, start_date="2029-01-01")) == 1


def test_activation_edit_and_cancellation(app):
    owner, ws, url, client, service = setup(app)
    sub = owner.post(url, new(client, service)).data
    schedule = f"{url}/{sub['id']}/schedule"
    assert owner.get(schedule).data == [], "a draft is not billed"
    owner.post(f"{url}/{sub['id']}/activate")
    first = owner.get(schedule).data
    assert len(first) == 12 and {r["amount"] for r in first} == {"1000.00"} and first[0]["status"] == "scheduled"

    # one row already billed: a price change must leave it alone
    query("UPDATE billing_schedules SET status = 'invoiced' WHERE id = $1", [first[0]["id"]])
    owner.put(f"{url}/{sub['id']}", {"startDate": "2027-01-01", "details": {"Unit": "A-12"}, "unitPrice": "1100"})
    edited = owner.get(schedule).data
    assert [r["amount"] for r in edited[:2]] == ["1000.00", "1100.00"]
    assert [r["id"] for r in edited] == [r["id"] for r in first]

    owner.post(f"{url}/{sub['id']}/cancel", {"reason": "Moving out", "effectiveDate": "2027-07-01"})
    after = owner.get(schedule).data
    assert [r["status"] for r in after] == ["invoiced"] + ["scheduled"] * 5 + ["void"] * 6


def test_activate_on_create_and_job_fills_missing_rows(app):
    owner, ws, url, client, service = setup(app)
    sub = owner.post(url, new(client, service, activate=True)).data
    assert len(owner.get(f"{url}/{sub['id']}/schedule").data) == 12
    query("DELETE FROM billing_schedules WHERE subscription_id = $1", [sub["id"]])
    assert refresh_schedules() >= 1
    assert len(owner.get(f"{url}/{sub['id']}/schedule").data) == 12
    other = setup(app)
    assert other[0].get(f"{other[2]}/{sub['id']}/schedule").status == 404
