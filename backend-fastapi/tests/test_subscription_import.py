"""Loading existing subscriptions must not bill the past or create overdue work."""
from app.database.session import query
from app.services import invoice_service
from tests.helpers import add_member, new_user, today
from tests.test_client_subscriptions import setup


def test_import_does_not_bill_what_was_already_billed(app):
    owner, ws, url, client, service = setup(app)
    base = f"/workspaces/{ws}"
    path = f"{base}/client-import/subscriptions"
    assert owner.put(f"{base}/catalogue-services/{service['id']}/task-schedule",
                     {"items": [{"name": "Visit", "everyMonths": 1}]}).status == 200
    head = "Client,Service,Start date,Billed up to,Price,Unit"
    good = f"{client['companyName']},{service['code']},{today(-100)},{today(0)},750,A-1"
    csv = "\n".join([head, good, good,
                     f"{client['companyName']},{service['code']},{today(-100)},,750,B-2",
                     f"Nobody,{service['code']},{today(0)},,750,C-3",
                     f"{client['companyName']},{service['code']},{today(-800)},{today(0)},750,D-4"])
    send = lambda commit: owner.raw("POST", f"{path}?fileName=old.csv{'&commit=true' if commit else ''}", csv.encode(), "application/octet-stream")  # noqa: E731
    check = send(False)
    assert check.status_code == 200, check.text
    assert [r["status"] for r in check.json()["data"]["rows"]] == ["ready", "duplicate", "error", "error", "error"], check.text
    assert owner.get(url).data == [], "checking saves nothing"

    done = send(True).json()["data"]
    assert done["counts"]["imported"] == 1, done
    sub = owner.get(url).data[0]
    assert sub["status"] == "active" and sub["unitPrice"] == "750.00"
    bills = query("SELECT status, period_start FROM billing_schedules WHERE subscription_id = $1", [sub["id"]]).rows
    assert {b["status"] for b in bills if str(b["period_start"]) <= today(0)} == {"void"}
    assert {b["status"] for b in bills if str(b["period_start"]) > today(0)} == {"scheduled"}
    invoice_service.generate_billing_row_invoices()
    assert not query("""SELECT 1 FROM invoices i JOIN invoice_items x ON x.invoice_id = i.id JOIN billing_schedules b ON b.id = x.billing_schedule_id
                         WHERE b.subscription_id = $1 AND b.period_start <= $2""", [sub["id"], today(0)]).rows
    assert not query("SELECT 1 FROM service_tasks WHERE subscription_id = $1 AND due_date < $2 AND status = 'scheduled'", [sub["id"], today(0)]).rows
    assert not query("SELECT 1 FROM client_notification_logs WHERE workspace_id = $1", [ws]).rows, "nothing is emailed"
    assert send(True).json()["data"]["counts"]["imported"] == 0, "the same file twice adds nothing"

    assert owner.http.get(f"/api/v1{path}/template").status_code == 200
    viewer = new_user(app, "impview")
    add_member(owner, ws, viewer, "viewer")
    assert viewer.raw("POST", f"{path}?fileName=a.csv", csv.encode(), "application/octet-stream").status_code == 403
