"""Documents: upload checks, versions, soft delete, the required-document checklist, email and expiry reminders, access."""
import io
import zipfile
from datetime import datetime, timezone

from app.database.session import query
from app.notifications.dispatcher import dispatch_client_due
from app.notifications.mailer import outbox
from app.services.subscription_reminder_service import queue_due
from tests.helpers import add_member, new_user, today
from tests.test_subscription_invoices import prepare

PDF = b"%PDF-1.4 agreement"


def setup(app):
    owner, base, sub_url, schedule = prepare(app)
    sub = owner.get(sub_url).data
    return owner, base, sub, f"{base}/client-documents"


def upload(owner, api, sub, data=PDF, name="agreement.pdf", **meta):
    params = "&".join(f"{k}={v}" for k, v in {"clientId": sub["clientId"], "subscriptionId": sub["id"], "fileName": name, **meta}.items())
    return owner.raw("POST", f"{api}?{params}", data, "application/octet-stream")


def office(part):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr(part, "<x/>")
    return buf.getvalue()


def test_upload_types_are_checked_by_content(app):
    owner, base, sub, api = setup(app)
    assert upload(owner, api, sub).status_code == 201
    assert upload(owner, api, sub, office("word/document.xml"), "terms.docx").status_code == 201
    assert upload(owner, api, sub, office("xl/workbook.xml"), "list.xlsx").status_code == 201
    for data, name in ((b"hello", "fake.pdf"), (office("xl/workbook.xml"), "wrong.docx"), (b"<html></html>", "page.html"), (b"", "empty.pdf")):
        assert upload(owner, api, sub, data, name).status_code == 400, name
    assert upload(owner, api, sub, b"%PDF" + b"0" * (20 * 1024 * 1024), "big.pdf").status_code == 413
    assert len(owner.get(f"{api}?subscriptionId={sub['id']}").data) == 3
    dates = upload(owner, api, sub, issueDate="2027-02-01", expiryDate="2027-01-01")
    assert dates.status_code == 400


def test_versions_download_and_soft_delete(app):
    owner, base, sub, api = setup(app)
    doc = upload(owner, api, sub, title="Tenancy", type="agreement").json()["data"]
    url = f"{api}/{doc['id']}"
    r = owner.raw("PUT", f"{url}/file?fileName=signed.pdf", b"%PDF-1.4 signed", "application/octet-stream")
    assert r.status_code == 200 and r.json()["data"]["version"] == 2
    assert [v["fileName"] for v in owner.get(url).data["versions"]] == ["signed.pdf", "agreement.pdf"]
    got = owner.http.get(f"/api/v1{url}/file")
    assert got.content == b"%PDF-1.4 signed" and got.headers["content-disposition"].startswith("attachment")
    assert owner.http.get(f"/api/v1{url}/file?version=1").content == PDF
    assert owner.put(url, {"title": "Tenancy 2027", "type": "agreement", "expiryDate": "2027-12-31"}).data["title"] == "Tenancy 2027"

    member = new_user(app)
    add_member(owner, base.split("/")[-1], member, "member")
    assert member.delete(url).status == 403
    assert owner.delete(url).status == 200
    assert owner.get(url).status == 404
    assert owner.http.get(f"/api/v1{url}/file").status_code == 404
    assert query("SELECT count(*) AS n FROM client_document_versions WHERE document_id = $1", [doc["id"]]).rows[0]["n"] == 2, "files are kept"


def test_checklist_flags_missing_and_expired(app):
    owner, base, sub, api = setup(app)
    service = owner.get(f"{base}/catalogue-services/{sub['serviceId']}").data
    body = {k: service[k] for k in ("name", "code", "categoryId", "description", "defaultPrice", "taxApplicable", "billingCycle", "cycleMonths",
                                    "termMonths", "billingMode", "invoiceLeadDays", "paymentTermsDays", "graceDays", "fields")}
    r = owner.put(f"{base}/catalogue-services/{service['id']}", {**body, "documents": ["Tenancy agreement", "Stamping", "Inventory list"]})
    assert r.status == 200, r.body
    upload(owner, api, sub, checklistName="Tenancy agreement")
    upload(owner, api, sub, checklistName="Stamping", expiryDate=today(-1))
    got = owner.get(f"{api}/checklist/{sub['id']}").data
    assert [(x["name"], x["status"]) for x in got] == [("Tenancy agreement", "received"), ("Stamping", "expired"), ("Inventory list", "missing")]


def test_email_documents_to_the_client(app):
    owner, base, sub, api = setup(app)
    first = upload(owner, api, sub, title="One").json()["data"]
    second = upload(owner, api, sub, name="two.pdf").json()["data"]
    outbox.clear()
    r = owner.post(f"{api}/email", {"documentIds": [first["id"], second["id"]], "subject": "Your documents", "message": "Attached."})
    assert r.status == 200, r.body
    dispatch_client_due(limit=500)
    [mail] = [m for m in outbox if m["subject"] == "Your documents"]
    assert [a["filename"] for a in mail["attachments"]] == ["agreement.pdf", "two.pdf"]
    other = setup(app)
    assert other[0].post(f"{other[3]}/email", {"documentIds": [first["id"]], "subject": "x", "message": "y"}).status == 400
    assert other[0].get(f"{other[3]}/{first['id']}").status == 404


def test_expiry_reminder_goes_to_staff_once_and_stops_when_replaced_by_a_new_date(app):
    owner, base, sub, api = setup(app)
    ws = base.split("/")[-1]
    rem = f"{base}/subscription-reminders"
    assert owner.put(f"{rem}/settings", {"enabled": True, "minGapHours": 24}).status == 200
    rule = next(r for r in owner.get(rem).data["rules"] if r["type"] == "document")
    saved = owner.put(f"{rem}/rules/{rule['id']}", {"name": rule["name"], "type": "document", "sendTime": "00:00", "skipWeekends": False,
                                                    "steps": rule["steps"]})
    assert saved.status == 200, saved.body
    doc = upload(owner, api, sub, title="Stamping", expiryDate=today(30)).json()["data"]
    now = datetime.now(timezone.utc).replace(hour=23, minute=0)
    assert queue_due(now, ws) == 1
    assert queue_due(now, ws) == 0
    [row] = query("SELECT * FROM client_notification_logs WHERE document_id = $1", [doc["id"]]).rows
    assert (row["audience"], row["message_code"]) == ("internal", "document_expiring") and "Stamping" in row["subject"]
    owner.put(f"{api}/{doc['id']}", {"title": "Stamping", "expiryDate": today(400)})
    dispatch_client_due(limit=500)
    assert query("SELECT status, last_error FROM client_notification_logs WHERE id = $1", [row["id"]]).rows[0]["last_error"] == "document changed or removed"
    assert owner.post(f"{rem}/rules", {"name": "Another", "type": "document", "steps": []}).status == 409
