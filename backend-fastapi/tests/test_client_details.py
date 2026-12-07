"""Client type, tags and the company's own fields (scope 4.4.1 to 4.4.3)."""
from tests.helpers import add_member, new_user, uniq
from tests.test_client_subscriptions import setup


def test_details_tags_and_own_fields(app):
    owner, ws, *_ = setup(app)
    base = f"/workspaces/{ws}"
    fields = [{"label": "Parent IC"}, {"label": "Level", "type": "dropdown", "options": ["Primary", "Secondary"]}]
    assert owner.put(f"{base}/client-fields", {"fields": fields}).status == 200
    assert owner.put(f"{base}/client-fields", {"fields": [{"label": "A"}, {"label": "a"}]}).status == 400

    body = {"companyName": f"Detail {uniq()}", "contactPerson": "D", "primaryEmail": f"d-{uniq()}@x.test", "phone": "+60 12 333 3333",
            "clientType": "individual", "industry": "Education", "whatsapp": "+60 12 444 4444", "source": "Referral",
            "tags": ["VIP", " vip ", "Evening"], "custom": {"Parent IC": "800101", "Level": "Primary", "Unknown": "x"}}
    r = owner.post(f"{base}/clients", body)
    assert r.status == 201, r.body
    c = r.data
    assert (c["clientType"], c["industry"], c["source"], c["tags"]) == ("individual", "Education", "Referral", ["VIP", "Evening"])
    assert c["custom"] == {"Parent IC": "800101", "Level": "Primary"}

    url = f"{base}/clients/{c['id']}"
    assert owner.patch(url, {"custom": {"Level": "College"}}).status == 400
    assert owner.patch(url, {"notes": "n"}).data["tags"] == ["VIP", "Evening"], "other edits keep them"
    cleared = owner.patch(url, {"tags": None, "clientType": None, "industry": None})
    assert cleared.status == 200, cleared.body
    assert cleared.data["industry"] is None and cleared.data["clientType"] == "individual"
    assert [x["id"] for x in owner.get(f"{base}/clients?q=Evening").data] == [c["id"]]
    assert owner.patch(url, {"tags": []}).data["tags"] == []

    manager = new_user(app, "fieldmgr")
    add_member(owner, ws, manager, "manager")
    assert manager.get(f"{base}/client-fields").status == 200
    assert manager.put(f"{base}/client-fields", {"fields": []}).status == 403
