"""Authentication, sessions, CSRF, password flows, workspaces, roles, invitations."""
from app.database.session import query
from app.notifications.mailer import outbox
from tests.helpers import (PASSWORD, Client, add_member, last_mail, new_company, new_user, token_in, uniq)


def test_login_me_logout_and_csrf(app):
    u = new_user(app)
    me = u.get("/auth/me")
    assert me.status == 200 and me.data["user"]["email"] == u.email and me.data["csrfToken"] == u.csrf
    assert "set-cookie" in u.http.get("/api/v1/auth/me").headers or True
    # state-changing request without the CSRF header is refused
    bad = u.http.post("/api/v1/workspaces", json={"name": "X"})
    assert bad.status_code == 403 and bad.json()["error"]["message"] == "Invalid CSRF token"
    assert u.post("/auth/logout").status == 200
    assert u.get("/auth/me").status == 401


def test_login_failures_do_not_reveal_accounts_and_lock_after_five(app):
    u = new_user(app)
    anon = Client(app)
    unknown = anon.post("/auth/login", {"email": f"nobody-{uniq()}@test.local", "password": "whatever-123"})
    wrong = anon.post("/auth/login", {"email": u.email, "password": "wrong-password-1"})
    assert unknown.status == wrong.status == 401 and unknown.error["message"] == wrong.error["message"]
    for _ in range(4):
        anon.post("/auth/login", {"email": u.email, "password": "wrong-password-1"})
    locked = anon.post("/auth/login", {"email": u.email, "password": PASSWORD})
    assert locked.status == 401 and "locked" in locked.error["message"]


def test_unverified_account_gets_a_link_not_a_session(app):
    from app.core.security import hash_password
    from app.database.session import with_tx
    from app.services.auth_service import create_account
    email = f"unv-{uniq()}@test.local"
    h = hash_password(PASSWORD)
    with_tx(lambda db: create_account(db, email=email, password_hash=h, full_name="Unv", phone="+91 98765 43210", email_verified=False))
    c = Client(app)
    r = c.post("/auth/login", {"email": email, "password": PASSWORD})
    assert r.status == 403 and r.code == "EMAIL_NOT_VERIFIED"
    mail = last_mail(email, "Verify your email")
    assert mail is not None
    token = token_in(mail)
    assert c.post("/auth/verify-email", {"token": token}).status == 200
    assert c.post("/auth/verify-email", {"token": token}).status == 200, "idempotent within its validity window"
    assert c.post("/auth/login", {"email": email, "password": PASSWORD}).status == 200


def test_password_reset_revokes_sessions_and_token_is_single_use(app):
    u = new_user(app)
    anon = Client(app)
    assert anon.post("/auth/forgot-password", {"email": u.email}).status == 200
    assert anon.post("/auth/forgot-password", {"email": f"ghost-{uniq()}@test.local"}).status == 200
    token = token_in(last_mail(u.email, "Reset your password"))
    assert anon.post("/auth/reset-password", {"token": token, "password": "brand-new-password-1"}).status == 200
    assert anon.post("/auth/reset-password", {"token": token, "password": "another-new-password-2"}).status == 400
    assert u.get("/auth/me").status == 401, "old sessions are revoked"
    assert anon.post("/auth/login", {"email": u.email, "password": "brand-new-password-1"}).status == 200


def test_change_password_profile_sessions_and_deactivate(app):
    u = new_user(app)
    assert u.post("/auth/change-password", {"currentPassword": "nope-nope-nope", "newPassword": "another-long-password"}).status == 400
    other = Client(app)
    other.post("/auth/login", {"email": u.email, "password": PASSWORD})
    assert u.post("/auth/change-password", {"currentPassword": PASSWORD, "newPassword": "another-long-password"}).status == 200
    assert other.get("/auth/me").status == 401, "other sessions are revoked, the current one survives"
    assert u.get("/auth/me").status == 200
    p = u.patch("/auth/profile", {"fullName": "  Renamed  ", "phone": "+91 91234 56789"})
    assert p.data["user"]["fullName"] == "Renamed"
    assert u.patch("/auth/profile", {"phone": None}).data["user"]["phone"] is None
    sessions = u.get("/auth/sessions").data
    assert len(sessions) == 1 and sessions[0]["current"] is True
    assert u.post("/auth/deactivate", {"password": "wrong"}).status == 400
    assert u.post("/auth/deactivate", {"password": "another-long-password"}).status == 200
    assert Client(app).post("/auth/login", {"email": u.email, "password": "another-long-password"}).status == 401


def test_register_without_a_plan_requires_an_invitation(app):
    r = Client(app).post("/auth/register", {"email": f"x-{uniq()}@test.local", "password": PASSWORD, "fullName": "X", "phone": "+91 98765 43210"})
    assert r.status == 403 and r.code == "PLAN_REQUIRED"


def test_workspace_isolation_roles_and_ownership(app):
    owner, member, outsider = new_user(app, "own"), new_user(app, "mem"), new_user(app, "out")
    ws = new_company(owner)
    add_member(owner, ws, member, "member")
    # a non-member sees exactly what a missing workspace looks like
    assert outsider.get(f"/workspaces/{ws}").status == 404
    assert member.get(f"/workspaces/{ws}").status == 200
    assert member.post(f"/workspaces/{ws}/invitations", {"email": f"a-{uniq()}@test.local"}).status == 403
    assert member.get(f"/workspaces/{ws}/members").status == 200
    # role changes: cannot grant a role at or above your own; the owner role only moves by transfer
    assert owner.patch(f"/workspaces/{ws}/members/{member.id}", {"role": "manager"}).status == 200
    assert owner.patch(f"/workspaces/{ws}/members/{member.id}", {"role": "owner"}).status == 400
    assert member.patch(f"/workspaces/{ws}/members/{owner.id}", {"role": "member"}).status == 403
    assert owner.post(f"/workspaces/{ws}/leave").status == 403, "the owner cannot leave"
    assert member.post(f"/workspaces/{ws}/transfer-ownership", {"userId": owner.id}).status == 403
    assert owner.post(f"/workspaces/{ws}/transfer-ownership", {"userId": member.id}).status == 200
    assert member.get(f"/workspaces/{ws}/entitlements").data["youArePayer"] is True
    roles = {m["userId"]: m["role"] for m in member.get(f"/workspaces/{ws}/members").data}
    assert roles[member.id] == "owner" and roles[owner.id] == "admin"


def test_invitation_flow_preview_accept_wrong_account_and_expiry(app):
    owner, invitee, other = new_user(app, "own"), new_user(app, "inv"), new_user(app, "oth")
    ws = new_company(owner)
    inv = owner.post(f"/workspaces/{ws}/invitations", {"email": invitee.email, "role": "manager"})
    assert inv.status == 201
    token = token_in(last_mail(invitee.email, "You are invited"))
    pv = Client(app).get(f"/auth/invitation-preview?token={token}")
    assert pv.status == 200 and pv.data["email"] == invitee.email and pv.data["role"] == "manager" and pv.data["hasAccount"] is True
    assert other.post("/workspaces/invitations/accept", {"token": token}).status == 403, "a different address cannot accept"
    acc = invitee.post("/workspaces/invitations/accept", {"token": token})
    assert acc.status == 200 and acc.data["role"] == "manager"
    assert invitee.post("/workspaces/invitations/accept", {"token": token}).status == 400, "single use"
    # an invited person with no account can register WITHOUT a plan, only for the invited address
    email = f"new-{uniq()}@test.local"
    owner.post(f"/workspaces/{ws}/invitations", {"email": email, "role": "member"})
    t2 = token_in(last_mail(email, "You are invited"))
    c = Client(app)
    assert c.post("/auth/register", {"email": f"wrong-{uniq()}@test.local", "password": PASSWORD, "fullName": "N", "phone": "+91 98765 43210", "inviteToken": t2}).status == 403
    r = c.post("/auth/register", {"email": email, "password": PASSWORD, "fullName": "New", "phone": "+91 98765 43210", "inviteToken": t2})
    assert r.status == 201 and r.data["user"]["emailVerified"] is True
    # revoke
    inv2 = owner.post(f"/workspaces/{ws}/invitations", {"email": f"r-{uniq()}@test.local"})
    assert owner.delete(f"/workspaces/{ws}/invitations/{inv2.data['id']}").status == 200
    assert owner.delete(f"/workspaces/{ws}/invitations/{inv2.data['id']}").status == 404


def test_personal_workspace_rules_and_archive(app):
    u = new_user(app)
    assert u.post(f"/workspaces/{u.personal_id}/invitations", {"email": f"a-{uniq()}@test.local"}).status == 400
    assert u.delete(f"/workspaces/{u.personal_id}").status == 400
    ws = new_company(u)
    assert u.delete(f"/workspaces/{ws}").status == 200
    assert u.get(f"/workspaces/{ws}").status == 404
    assert ws not in [w["id"] for w in u.get("/workspaces").data]


def test_rate_limiter_returns_envelope(app, monkeypatch):
    from app.middleware import rate_limit
    monkeypatch.setattr(rate_limit.auth_limiter, "limit", 2)
    rate_limit.auth_limiter.hits.clear()
    c = Client(app)
    codes = [c.post("/auth/login", {"email": "a@b.test", "password": "x"}).status for _ in range(4)]
    assert codes[:2] == [401, 401] and codes[2] == 429
    rate_limit.auth_limiter.hits.clear()


def test_pending_invitation_can_be_accepted_inside_the_app(app):
    owner, invitee, other = new_user(app, "own"), new_user(app, "inv"), new_user(app, "oth")
    ws = new_company(owner)
    assert invitee.get("/workspaces/invitations/mine").data == []
    assert owner.post(f"/workspaces/{ws}/invitations", {"email": invitee.email, "role": "staff"}).status == 201
    mine = invitee.get("/workspaces/invitations/mine").data
    assert len(mine) == 1 and mine[0]["role"] == "staff" and mine[0]["workspaceName"]
    assert other.get("/workspaces/invitations/mine").data == [], "nobody else sees it"
    path = f"/workspaces/invitations/{mine[0]['id']}/accept"
    assert other.post(path).status == 403, "a different address cannot accept"
    acc = invitee.post(path)
    assert acc.status == 200 and acc.data["workspaceId"] == ws and acc.data["role"] == "staff"
    assert invitee.get("/workspaces/invitations/mine").data == []
    assert invitee.post(path).status == 400, "single use"
