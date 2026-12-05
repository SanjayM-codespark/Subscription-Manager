"""Service catalogue (company workspaces)."""
from tests.helpers import add_member, new_company, new_user, uniq


def body(**over):
    return {"name": f"Unit Rental {uniq()}", "code": f"r{uniq()}", "defaultPrice": "1000.00", "billingCycle": "monthly", "termMonths": 12,
            "fields": [{"label": "Unit", "type": "text", "required": True}, {"label": "Level", "type": "dropdown", "options": ["1", "2"]}],
            "documents": ["Tenancy agreement", "Stamping"], **over}


def setup(app):
    owner = new_user(app, "cat")
    ws = new_company(owner)
    return owner, f"/workspaces/{ws}/catalogue-services", ws


def test_create_read_update_and_deactivate(app):
    owner, url, _ = setup(app)
    r = owner.post(url, body())
    assert r.status == 201, r.body
    s = r.data
    assert s["code"] == s["code"].upper() and s["currency"] == "USD" and s["isActive"] is True
    assert [f["label"] for f in s["fields"]] == ["Unit", "Level"] and s["documents"] == ["Tenancy agreement", "Stamping"]
    changed = owner.put(f"{url}/{s['id']}", body(name=s["name"], code=s["code"], termMonths=None, documents=["Deposit receipt"], fields=[]))
    assert changed.status == 200, changed.body
    assert changed.data["termMonths"] is None and changed.data["fields"] == [] and changed.data["documents"] == ["Deposit receipt"]
    off = owner.patch(f"{url}/{s['id']}/status", {"isActive": False})
    assert off.data["isActive"] is False
    assert owner.get(f"{url}?status=active").data == []
    assert [x["id"] for x in owner.get(f"{url}?status=inactive&q={s['code']}").data] == [s["id"]]


def test_validation_and_duplicates(app):
    owner, url, _ = setup(app)
    first = owner.post(url, body()).data
    assert owner.post(url, body(name=first["name"].upper())).status == 409
    assert owner.post(url, body(code=first["code"].lower())).status == 409
    custom = owner.post(url, body(billingCycle="custom"))
    assert custom.status == 400 and "cycleMonths" in custom.error["details"]
    assert owner.post(url, body(fields=[{"label": "A", "type": "dropdown"}])).status == 400
    assert owner.post(url, body(documents=["x", "X"])).status == 400
    assert owner.post(url, body(categoryId="00000000-0000-0000-0000-000000000000")).status == 400


def test_access_rules(app):
    owner, url, ws = setup(app)
    service = owner.post(url, body()).data
    member = new_user(app)
    add_member(owner, ws, member, "member")
    assert member.get(url).status == 200
    assert member.post(url, body()).status == 403
    assert new_user(app).get(url).status == 404
    assert owner.get(f"/workspaces/{owner.personal_id}/catalogue-services").status == 403
    other_ws = new_company(owner)
    assert owner.get(f"/workspaces/{other_ws}/catalogue-services/{service['id']}").status == 404


def test_category_in_use_is_switched_off_not_deleted(app):
    owner, url, ws = setup(app)
    category = owner.post(f"/workspaces/{ws}/service-categories", {"name": f"Rental {uniq()}"}).data
    assert owner.post(url, body(categoryId=category["id"])).data["categoryName"] == category["name"]
    assert owner.delete(f"/workspaces/{ws}/service-categories/{category['id']}").data == {"removed": True, "deactivated": True}
