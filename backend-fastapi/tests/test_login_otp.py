"""Two-step sign-in: an emailed one-time code, switched on and off by an operator."""
import re

import pytest

from app.core.security import sha256
from app.database.session import query
from app.services import runtime_settings as rs
from app.core.security import hash_password
from app.database.session import with_tx
from app.services.auth_service import create_account
from tests.helpers import PASSWORD, Client, grant_subscription, last_mail, new_operator, new_user, uniq

CFG = "/platform-admin/config/app"


@pytest.fixture()
def otp_on(app):
    op = new_operator(app)
    assert op.put(CFG, {"values": {"LOGIN_OTP_ENABLED": "true"}}).status == 200
    yield op
    query("UPDATE system_settings SET value = value - 'LOGIN_OTP_ENABLED' - 'LOGIN_OTP_TTL_MINUTES' WHERE key = 'app_config'")
    rs.invalidate()


def code_of(email):
    return re.search(r"finish signing in: (\d{6})", last_mail(email, "Your sign-in code")["text"]).group(1)


def make_user():
    """A verified customer who has NOT signed in (new_user signs in, which this feature intercepts)."""
    u = type("U", (), {})()
    u.email = f"otp-{uniq()}@test.local"
    h = hash_password(PASSWORD)
    user = with_tx(lambda db: create_account(db, email=u.email, password_hash=h, full_name="Otp Person", phone="+91 98765 43210", email_verified=True))
    u.id = user["id"]
    grant_subscription(user["id"], "business")
    return u


def start(app):
    u = make_user()
    c = Client(app)
    r = c.post("/auth/login", {"email": u.email, "password": PASSWORD})
    return u, c, r


def test_off_by_default_signs_in_with_the_password_alone(app):
    u = new_user(app)  # new_user signs in through the normal endpoint
    assert u.csrf


def test_enabled_login_gives_no_session_until_the_code_is_entered(app, otp_on):
    u, c, r = start(app)
    assert r.status == 200 and r.data["otpRequired"] is True and "user" not in r.data and "csrfToken" not in r.data
    assert "rm_session" not in "".join(r.raw.headers.get("set-cookie", "")) and not c.http.cookies
    assert r.data["email"].endswith("@test.local") and "*" in r.data["email"] and u.email not in str(r.data)
    assert c.get("/auth/me").status == 401, "the password alone opens nothing"
    assert c.get("/workspaces").status == 401
    ok = c.post("/auth/login/verify-otp", {"challenge": r.data["challenge"], "code": code_of(u.email)})
    assert ok.status == 200 and ok.data["user"]["email"] == u.email and ok.data["csrfToken"]
    c.csrf = ok.data["csrfToken"]
    assert c.get("/auth/me").status == 200
    # single use
    again = Client(app).post("/auth/login/verify-otp", {"challenge": r.data["challenge"], "code": code_of(u.email)})
    assert again.status == 401 and again.code == "OTP_EXPIRED"


def test_wrong_codes_are_counted_and_lock_the_challenge(app, otp_on):
    u, c, r = start(app)
    good = code_of(u.email)
    bad = "000000" if good != "000000" else "111111"
    first = c.post("/auth/login/verify-otp", {"challenge": r.data["challenge"], "code": bad})
    assert first.status == 401 and first.code == "OTP_INVALID" and first.error["details"]["attemptsLeft"] == 4
    for _ in range(4):
        last = c.post("/auth/login/verify-otp", {"challenge": r.data["challenge"], "code": bad})
    assert last.code == "OTP_EXPIRED", "five wrong guesses end the challenge"
    assert c.post("/auth/login/verify-otp", {"challenge": r.data["challenge"], "code": good}).status == 401, "even the right code no longer works"
    assert c.post("/auth/login/verify-otp", {"challenge": r.data["challenge"], "code": "12ab56"}).status == 400


def test_expired_code_and_a_new_login_replaces_the_old_code(app, otp_on):
    u, c, r = start(app)
    old = code_of(u.email)
    r2 = c.post("/auth/login", {"email": u.email, "password": PASSWORD})
    assert c.post("/auth/login/verify-otp", {"challenge": r.data["challenge"], "code": old}).status == 401, "only the newest code works"
    query("UPDATE login_otps SET expires_at = now() - interval '1 second' WHERE challenge_hash = $1", [sha256(r2.data["challenge"])])
    assert c.post("/auth/login/verify-otp", {"challenge": r2.data["challenge"], "code": code_of(u.email)}).code == "OTP_EXPIRED"
    assert query("SELECT count(*) AS n FROM login_otps WHERE code_hash = $1", [old]).rows[0]["n"] == 0, "the code is never stored in clear"


def test_resend_is_throttled_and_replaces_the_code(app, otp_on):
    u, c, r = start(app)
    first = code_of(u.email)
    assert c.post("/auth/login/resend-otp", {"challenge": r.data["challenge"]}).code == "OTP_RESEND_WAIT"
    query("UPDATE login_otps SET sent_at = now() - interval '1 minute'")
    assert c.post("/auth/login/resend-otp", {"challenge": r.data["challenge"]}).status == 200
    second = code_of(u.email)
    if second != first:
        assert c.post("/auth/login/verify-otp", {"challenge": r.data["challenge"], "code": first}).status == 401
    assert c.post("/auth/login/verify-otp", {"challenge": r.data["challenge"], "code": second}).status == 200


def test_wrong_password_never_gets_a_code(app, otp_on):
    u = make_user()
    c = Client(app)
    bad = c.post("/auth/login", {"email": u.email, "password": "wrong-password-123"})
    assert bad.status == 401 and "challenge" not in (bad.data or {})
    assert query("SELECT count(*) AS n FROM login_otps WHERE user_id = $1", [u.id]).rows[0]["n"] == 0


def test_only_operators_change_the_setting_and_turning_it_off_restores_password_login(app, otp_on):
    assert Client(app).put(CFG, {"values": {"LOGIN_OTP_ENABLED": "false"}}).status in (401, 403, 404)
    cfg = {f["name"]: f for f in otp_on.get(CFG).data["fields"]}
    assert cfg["LOGIN_OTP_ENABLED"]["value"] == "true" and cfg["LOGIN_OTP_TTL_MINUTES"]["kind"] == "int"
    assert otp_on.put(CFG, {"values": {"LOGIN_OTP_TTL_MINUTES": "2"}}).status == 400
    assert otp_on.put(CFG, {"values": {"LOGIN_OTP_TTL_MINUTES": "5"}}).status == 200
    u, c, r = start(app)
    assert r.data["expiresInSeconds"] == 300
    assert otp_on.put(CFG, {"values": {"LOGIN_OTP_ENABLED": "false"}}).status == 200
    c2 = Client(app)
    r2 = c2.post("/auth/login", {"email": u.email, "password": PASSWORD})
    assert r2.status == 200 and r2.data["user"]["email"] == u.email and "otpRequired" not in r2.data
