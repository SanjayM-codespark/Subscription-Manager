"""A user's own details; their signature goes on the client emails they send, not on automatic ones (scope 4.3.5)."""
from app.database.session import query
from app.notifications import mailer
from app.notifications.dispatcher import process_client_one
from tests.helpers import today
from tests.test_subscription_invoices import prepare


def test_signature_only_on_emails_the_user_sends(app):
    owner, base, sub_url, _ = prepare(app)
    client_id = owner.get(sub_url).data["clientId"]
    r = owner.patch("/auth/profile", {"fullName": "Meena", "whatsapp": "+60 12 555 5555", "signature": "Meena R\nAccounts"})
    assert r.status == 200, r.body
    assert r.data["user"]["signature"] == "Meena R\nAccounts" and r.data["user"]["whatsapp"] == "+60 12 555 5555"
    assert owner.patch("/auth/profile", {"fullName": "Meena R"}).data["user"]["signature"], "left out means unchanged"

    assert owner.post(f"{base}/client-statements/{client_id}/send", {"from": today(-30), "to": today(0)}).status == 200
    row = query("SELECT * FROM client_notification_logs WHERE client_id = $1 AND template = 'statement'", [client_id]).rows[0]
    mailer.outbox.clear()
    assert process_client_one(row) == "sent"
    assert mailer.outbox[-1]["text"].endswith("Meena R\nAccounts")
    mailer.outbox.clear()
    assert process_client_one({**row, "triggered_by": None}) == "sent"
    assert "Accounts" not in mailer.outbox[-1]["text"]

    assert owner.patch("/auth/profile", {"signature": ""}).data["user"]["signature"] is None
