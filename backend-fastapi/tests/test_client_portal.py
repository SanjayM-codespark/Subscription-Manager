"""Client portal: the emailed link shows one client's own records and nothing else (scope 4.15.1)."""
from fastapi.testclient import TestClient

from app.database.session import pool, query
from app.notifications import dispatcher, mailer
from app.services import invoice_service
from tests.test_subscription_invoices import prepare


def _send(owner, base, client_id):
    r = owner.post(f"{base}/clients/{client_id}/portal/send", {})
    assert r.status == 200, r.body
    row = query("SELECT * FROM client_notification_logs WHERE template = 'portal_link' AND client_id = $1 ORDER BY created_at DESC LIMIT 1",
                [client_id]).rows[0]
    mail = invoice_service.reminder_attachment(pool, row)
    token = mail["cta"]["url"].split("#")[1]
    assert token in mail["text"] and token not in row["body_text"]
    assert not query("SELECT 1 FROM client_portal_links WHERE token_hash = $1", [token]).rowcount, "only the hash is kept"
    return token


def test_link_shows_own_records_and_can_be_switched_off(app):
    owner, base, sub_url, _ = prepare(app)
    sub = owner.get(sub_url).data
    client_id = sub["clientId"]
    quote = owner.post(f"{sub_url}/quotations", {}).data[0]
    other, other_base, other_url, _ = prepare(app)
    other_quote = other.post(f"{other_url}/quotations", {}).data[0]
    token = _send(owner, base, client_id)

    anon = TestClient(app)
    get = lambda path, t=token: anon.get(f"/api/v1/portal{path}", headers={"X-Portal-Token": t})  # noqa: E731
    data = get("").json()["data"]
    assert [s["id"] for s in data["subscriptions"]] == [sub["id"]]
    assert [q["id"] for q in data["quotations"]] == [quote["id"]] and data["documents"] == []
    assert get(f"/quotations/{quote['id']}/pdf").content.startswith(b"%PDF")
    assert get(f"/quotations/{other_quote['id']}/pdf").status_code == 404, "another client's record"
    assert get("", "wrong").status_code == 404 and get("", "").status_code == 404

    post = lambda qid: anon.post(f"/api/v1/portal/quotations/{qid}/decision", json={"status": "approved"}, headers={"X-Portal-Token": token})  # noqa: E731
    assert post(other_quote["id"]).status_code == 404
    answered = post(quote["id"])
    assert answered.status_code == 200 and answered.json()["data"]["quotations"][0]["status"] == "approved", answered.text
    assert post(quote["id"]).status_code == 409
    assert owner.get(f"{sub_url}/quotations").data[0]["answeredByClient"] is True
    assert query("SELECT 1 FROM client_notification_logs WHERE template = 'quotation_answer' AND client_id = $1", [client_id]).rowcount == 1

    assert owner.delete(f"{base}/clients/{client_id}/portal").status == 200, "switched off"
    assert get("").status_code == 404


def test_worker_sends_the_link_and_the_log_never_holds_it(app):
    owner, base, sub_url, _ = prepare(app)
    client_id = owner.get(sub_url).data["clientId"]
    assert owner.post(f"{base}/clients/{client_id}/portal/send", {}).status == 200
    row = query("SELECT * FROM client_notification_logs WHERE template = 'portal_link' AND client_id = $1", [client_id]).rows[0]
    mailer.outbox.clear()
    assert dispatcher.process_client_one(row) == "sent"
    assert "/portal#" in str(mailer.outbox[-1])
    stored = query("SELECT body_text FROM client_notification_logs WHERE id = $1", [row["id"]]).rows[0]["body_text"]
    assert "/portal#" not in stored
