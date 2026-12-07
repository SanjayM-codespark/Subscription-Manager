"""Authentication business logic (modules/auth/service.js)."""
from __future__ import annotations

import hmac
import secrets
from datetime import datetime, timezone

from app.core.config import env
from app.core.logging import logger
from app.services import runtime_settings as rs
from app.core.errors import AppError, bad_request, conflict, email_not_verified, unauthorized
from app.core.security import hash_password, random_token, sha256, verify_password
from app.database.session import pool, query, with_tx
from app.notifications import email_templates as tpl
from app.notifications.mailer import send_mail
from app.services.audit import audit

MAX_FAILED = 5
LOCK_MINUTES = 15
VERIFY_TTL_H = 48
RESET_TTL_H = 1
_dummy_hash = None


def public_user(u) -> dict:
    return {
        "id": u["id"],
        "email": u["email"],
        "fullName": u["full_name"],
        "phone": u.get("phone"),
        "whatsapp": u.get("whatsapp"),
        "signature": u.get("email_signature"),
        "emailVerified": bool(u["email_verified_at"]),
    }


def _issue_verification(db, user) -> str:
    token = random_token()
    db.query(
        """INSERT INTO email_verification_tokens(user_id, token_hash, expires_at)
     VALUES ($1,$2, now() + make_interval(hours => $3))""",
        [user["id"], sha256(token), VERIFY_TTL_H],
    )
    return token


def create_account(db, *, email, password_hash, full_name, phone, timezone="UTC", currency="USD",
                   email_verified=False, ip=None):
    """Creates the user, their personal workspace and the owner membership."""
    dup = db.query("SELECT 1 FROM users WHERE email = $1", [email])
    if dup.rowcount:
        raise conflict("An account with this email already exists", {"code": "EMAIL_EXISTS"})
    u = db.query(
        "INSERT INTO users(email, password_hash, full_name, phone, email_verified_at) VALUES ($1,$2,$3,$4, CASE WHEN $5 THEN now() END) RETURNING *",
        [email, password_hash, full_name, phone, email_verified],
    ).rows[0]
    ws = db.query(
        "INSERT INTO workspaces(name, type, timezone, default_currency, created_by) VALUES ($1,'personal',$2,$3,$4) RETURNING id",
        ["Personal", timezone, currency, u["id"]],
    ).rows[0]
    db.query("INSERT INTO workspace_members(workspace_id, user_id, role) VALUES ($1,$2,'owner')", [ws["id"], u["id"]])
    audit(db, workspace_id=ws["id"], actor_id=u["id"], action="user.registered", entity_type="user", entity_id=u["id"], ip=ip)
    return u


def create_verification_token(user_id) -> str:
    """A fresh verification token for an account (the paid-activation email carries it)."""
    return _issue_verification(pool, {"id": user_id})


def send_verification_for(user_id) -> None:
    rows = query("SELECT * FROM users WHERE id = $1", [user_id]).rows
    u = rows[0] if rows else None
    if not u or u["email_verified_at"]:
        return
    token = _issue_verification(pool, u)
    try:
        send_mail(to=u["email"], **tpl.verify_email(u["full_name"], token))
    except Exception:
        pass


def register(*, email, password, fullName, phone, timezone, currency, inviteToken, ip):
    """Sign-up WITHOUT payment exists only for people joining a company through an invitation."""
    inv = None
    if inviteToken:
        rows = query(
            "SELECT email FROM workspace_invitations WHERE token_hash = $1 AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at > now()",
            [sha256(inviteToken)],
        ).rows
        inv = rows[0] if rows else None
    if not inv or inv["email"].lower() != email:
        raise AppError(403, "PLAN_REQUIRED", "Choose a plan to create an account. Sign-up without a plan is only available through a team invitation.")
    password_hash = hash_password(password)
    user = with_tx(lambda db: create_account(db, email=email, password_hash=password_hash, full_name=fullName, phone=phone,
                                             timezone=timezone, currency=currency, email_verified=True, ip=ip))
    return public_user(user)


def verify_email(token: str) -> None:
    """Idempotent: a link that was already used still reports success while within its validity window."""
    def run(db):
        rows = db.query(
            """UPDATE email_verification_tokens SET used_at = COALESCE(used_at, now())
        WHERE token_hash = $1 AND expires_at > now() RETURNING user_id""",
            [sha256(token)],
        ).rows
        if not rows:
            raise bad_request("Verification link is invalid or has expired")
        # RETURNING only on the first verification, so a re-clicked link never sends a second welcome
        first = db.query("UPDATE users SET email_verified_at = now() WHERE id = $1 AND email_verified_at IS NULL RETURNING id", [rows[0]["user_id"]]).rows
        if first:
            # a free trial starts only now, when the customer has proved they own the mailbox
            from app.services.trial_service import activate_on_verification  # imported here: trial_service imports this module
            activate_on_verification(db, rows[0]["user_id"])
        return rows[0]["user_id"] if first else None
    user_id = with_tx(run)
    if user_id:
        _send_welcome(user_id)


def _send_welcome(user_id) -> None:
    """The welcome + how-to-begin mail, sent once when a paying customer verifies their email (wording: admin panel).
    A failure here never fails the verification."""
    try:
        rows = query(
            """SELECT u.email, u.full_name, p.name AS plan_name, p.features
       FROM users u JOIN subscriptions s ON s.user_id = u.id JOIN subscription_plans p ON p.id = s.plan_id WHERE u.id = $1""",
            [user_id],
        ).rows
        if not rows:
            return  # no subscription (e.g. a member who joined through an invitation): nothing to welcome them to
        r = rows[0]
        send_mail(to=r["email"], **tpl.welcome(r["full_name"], plan=r["plan_name"], company_workspaces=bool((r["features"] or {}).get("companyWorkspaces"))))
    except Exception:  # noqa: BLE001
        pass


def _send_fresh_verification(u) -> bool:
    recent = query("SELECT 1 FROM email_verification_tokens WHERE user_id = $1 AND created_at > now() - interval '1 minute'", [u["id"]])
    if recent.rowcount:
        return False
    token = _issue_verification(pool, u)
    try:
        send_mail(to=u["email"], **tpl.verify_email(u["full_name"], token))
    except Exception:
        pass
    return True


def resend_verification_by_email(email: str) -> None:
    rows = query("SELECT * FROM users WHERE email = $1 AND status = 'active' AND email_verified_at IS NULL", [email]).rows
    if rows:
        _send_fresh_verification(rows[0])


def resend_verification(user_id) -> None:
    u = query("SELECT * FROM users WHERE id = $1", [user_id]).rows[0]
    if u["email_verified_at"]:
        return
    token = _issue_verification(pool, u)
    try:
        send_mail(to=u["email"], **tpl.verify_email(u["full_name"], token))
    except Exception:
        pass


def create_session(user_id, ip, user_agent):
    token = random_token()
    csrf = random_token(16)
    query(
        """INSERT INTO sessions(user_id, token_hash, csrf_token, ip, user_agent, expires_at)
     VALUES ($1,$2,$3,$4,$5, now() + make_interval(days => $6))""",
        [user_id, sha256(token), csrf, ip, user_agent[:300] if user_agent else None, int(rs.get("SESSION_TTL_DAYS"))],
    )
    return {"token": token, "csrf": csrf}


def login(*, email, password, ip, user_agent):
    global _dummy_hash
    rows = query("SELECT * FROM users WHERE email = $1", [email]).rows
    u = rows[0] if rows else None
    if not u:
        # equalise timing so unknown emails are not distinguishable
        if _dummy_hash is None:
            _dummy_hash = hash_password("dummy-password-for-timing")
        verify_password(_dummy_hash, password)
        raise unauthorized("Invalid email or password")
    if u["locked_until"] and u["locked_until"] > datetime.now(timezone.utc):
        raise unauthorized("Account temporarily locked. Try again later.")
    if not verify_password(u["password_hash"], password):
        lock = u["failed_logins"] + 1 >= MAX_FAILED
        query(
            """UPDATE users SET failed_logins = CASE WHEN $2 THEN 0 ELSE failed_logins + 1 END,
              locked_until = CASE WHEN $2 THEN now() + make_interval(mins => $3) ELSE locked_until END
        WHERE id = $1""",
            [u["id"], lock, LOCK_MINUTES],
        )
        audit(None, actor_id=u["id"], action="auth.login_failed", entity_type="user", entity_id=u["id"], ip=ip)
        raise unauthorized("Invalid email or password")
    if u["status"] != "active":
        raise unauthorized("Invalid email or password")
    # only the owner of the mailbox gets in: an unverified account receives a fresh link instead of a session
    if not u["email_verified_at"]:
        _send_fresh_verification(u)
        audit(None, actor_id=u["id"], action="auth.login_blocked_unverified", entity_type="user", entity_id=u["id"], ip=ip)
        raise email_not_verified("Please verify your email address before signing in. We have sent you a verification link.")
    query("UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = $1", [u["id"]])
    # two-step sign-in: the password alone opens nothing; a code emailed to the account holder completes it
    if rs.login_otp_enabled():
        audit(None, actor_id=u["id"], action="auth.otp_sent", entity_type="user", entity_id=u["id"], ip=ip)
        return {"otpRequired": True, **_start_otp(u, ip)}
    return _finish_login(u, ip, user_agent)


def _finish_login(u, ip, user_agent):
    query("UPDATE users SET last_login_at = now() WHERE id = $1", [u["id"]])
    session = create_session(u["id"], ip, user_agent)
    audit(None, actor_id=u["id"], action="auth.login", entity_type="user", entity_id=u["id"], ip=ip)
    return {"user": public_user(u), **session}


# ---------------------------------------------------------------- two-step sign-in (email code)
OTP_MAX_ATTEMPTS = 5
OTP_MAX_RESENDS = 5
OTP_RESEND_SECONDS = 30


def _otp_hash(challenge: str, code: str) -> str:
    return sha256(f"{challenge}:{code}")


def _mask_email(email: str) -> str:
    name, _, domain = email.partition("@")
    return f"{name[:2]}{'*' * max(1, len(name) - 2)}@{domain}"


def _send_otp(u, code: str) -> None:
    minutes = rs.login_otp_ttl_minutes()
    if not rs.get("SMTP_HOST") and not env.is_prod:
        logger.warning("DEV ONLY (SMTP not configured): sign-in code for %s is %s", u["email"], code)
    send_mail(to=u["email"], **tpl.login_code(u["full_name"], code=code, minutes=minutes))


def _start_otp(u, ip) -> dict:
    challenge = random_token()
    code = f"{secrets.randbelow(10 ** 6):06d}"
    minutes = rs.login_otp_ttl_minutes()

    def run(db):
        db.query("UPDATE login_otps SET consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL", [u["id"]])  # only the newest code works
        db.query("INSERT INTO login_otps(user_id, challenge_hash, code_hash, ip, expires_at) VALUES ($1,$2,$3,$4, now() + make_interval(mins => $5))",
                 [u["id"], sha256(challenge), _otp_hash(challenge, code), ip, minutes])
    with_tx(run)
    try:
        _send_otp(u, code)
    except Exception as e:  # noqa: BLE001
        logger.warning("sign-in code email failed: %s", e)
        raise AppError(503, "OTP_EMAIL_FAILED", "We could not send the sign-in code. Please try again in a moment.")
    return {"challenge": challenge, "email": _mask_email(u["email"]), "expiresInSeconds": minutes * 60, "resendAfterSeconds": OTP_RESEND_SECONDS}


def _open_challenge(db, challenge: str):
    rows = db.query(
        """SELECT o.*, u.email, u.full_name, u.status AS user_status, u.email_verified_at, u.id AS uid FROM login_otps o JOIN users u ON u.id = o.user_id
        WHERE o.challenge_hash = $1 FOR UPDATE OF o""", [sha256(challenge)]).rows
    o = rows[0] if rows else None
    if not o or o["consumed_at"] or o["expires_at"] <= datetime.now(timezone.utc) or o["user_status"] != "active" or not o["email_verified_at"]:
        raise AppError(401, "OTP_EXPIRED", "This sign-in code has expired. Please sign in again.")
    return o


def verify_login_otp(*, challenge, code, ip, user_agent):
    def run(db):
        o = _open_challenge(db, challenge)
        if not hmac.compare_digest(o["code_hash"], _otp_hash(challenge, code)):
            n = db.query("UPDATE login_otps SET attempts = attempts + 1, consumed_at = CASE WHEN attempts + 1 >= $2 THEN now() END WHERE id = $1 RETURNING attempts",
                         [o["id"], OTP_MAX_ATTEMPTS]).rows[0]["attempts"]
            audit(db, actor_id=o["uid"], action="auth.otp_failed", entity_type="user", entity_id=o["uid"], ip=ip)
            left = OTP_MAX_ATTEMPTS - n
            msg = "That code is not correct." + (f" {left} attempt{'' if left == 1 else 's'} left." if left > 0 else " Please sign in again.")
            return {"error": AppError(401, "OTP_INVALID" if left > 0 else "OTP_EXPIRED", msg, {"attemptsLeft": max(left, 0)})}
        db.query("UPDATE login_otps SET consumed_at = now() WHERE id = $1", [o["id"]])  # single use
        return {"user": db.query("SELECT * FROM users WHERE id = $1", [o["uid"]]).rows[0]}
    out = with_tx(run)
    if "error" in out:  # raised after the transaction so the failed-attempt counter is kept
        raise out["error"]
    return _finish_login(out["user"], ip, user_agent)


def resend_login_otp(challenge: str, ip) -> dict:
    code = f"{secrets.randbelow(10 ** 6):06d}"
    minutes = rs.login_otp_ttl_minutes()

    def run(db):
        o = _open_challenge(db, challenge)
        if o["resend_count"] >= OTP_MAX_RESENDS:
            raise AppError(429, "OTP_RESEND_LIMIT", "Too many codes requested. Please sign in again.")
        if (datetime.now(timezone.utc) - o["sent_at"]).total_seconds() < OTP_RESEND_SECONDS:
            raise AppError(429, "OTP_RESEND_WAIT", f"Please wait {OTP_RESEND_SECONDS} seconds before asking for another code.")
        db.query("UPDATE login_otps SET code_hash = $2, attempts = 0, resend_count = resend_count + 1, sent_at = now(), expires_at = now() + make_interval(mins => $3) WHERE id = $1",
                 [o["id"], _otp_hash(challenge, code), minutes])
        return o
    o = with_tx(run)
    try:
        _send_otp(o, code)
    except Exception as e:  # noqa: BLE001
        logger.warning("sign-in code email failed: %s", e)
        raise AppError(503, "OTP_EMAIL_FAILED", "We could not send the sign-in code. Please try again in a moment.")
    return {"expiresInSeconds": minutes * 60, "resendAfterSeconds": OTP_RESEND_SECONDS}


def logout(session_id) -> None:
    query("UPDATE sessions SET revoked_at = now() WHERE id = $1", [session_id])


def me(user_id, session_id) -> dict:
    u = query("SELECT * FROM users WHERE id = $1", [user_id]).rows[0]
    s = query("SELECT csrf_token FROM sessions WHERE id = $1", [session_id]).rows[0]
    return {"user": public_user(u), "csrfToken": s["csrf_token"]}


def forgot_password(email: str) -> None:
    rows = query("SELECT * FROM users WHERE email = $1 AND status = 'active'", [email]).rows
    if not rows:
        return  # always respond identically so emails cannot be enumerated
    u = rows[0]
    token = random_token()
    query("INSERT INTO password_reset_tokens(user_id, token_hash, expires_at) VALUES ($1,$2, now() + make_interval(hours => $3))",
          [u["id"], sha256(token), RESET_TTL_H])
    try:
        send_mail(to=u["email"], **tpl.reset_password(u["full_name"], token))
    except Exception:
        pass


def reset_password(token: str, new_password: str, ip) -> None:
    h = hash_password(new_password)

    def run(db):
        rows = db.query(
            """UPDATE password_reset_tokens SET used_at = now()
        WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id""",
            [sha256(token)],
        ).rows
        if not rows:
            raise bad_request("Reset link is invalid or has expired")
        uid = rows[0]["user_id"]
        db.query("UPDATE users SET password_hash = $2, failed_logins = 0, locked_until = NULL WHERE id = $1", [uid, h])
        db.query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", [uid])
        db.query("UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL", [uid])
        audit(db, actor_id=uid, action="auth.password_reset", entity_type="user", entity_id=uid, ip=ip)
    with_tx(run)


def change_password(user_id, session_id, current_password, new_password, ip) -> None:
    u = query("SELECT password_hash FROM users WHERE id = $1", [user_id]).rows[0]
    if not verify_password(u["password_hash"], current_password):
        raise bad_request("Current password is incorrect")
    h = hash_password(new_password)

    def run(db):
        db.query("UPDATE users SET password_hash = $2 WHERE id = $1", [user_id, h])
        # revoke every other session
        db.query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND id <> $2 AND revoked_at IS NULL", [user_id, session_id])
        audit(db, actor_id=user_id, action="auth.password_changed", entity_type="user", entity_id=user_id, ip=ip)
    with_tx(run)


def update_profile(user_id, full_name, phone, phone_provided: bool, extra: dict | None = None) -> dict:
    """`extra` holds only what was sent: whatsapp, signature. An empty text clears it."""
    params = [user_id, full_name, phone, phone_provided]
    sets = ""
    for key, column in (("whatsapp", "whatsapp"), ("signature", "email_signature")):
        if key in (extra or {}):
            params.append(extra[key] or None)
            sets += f", {column} = ${len(params)}"
    rows = query(
        f"""UPDATE users SET full_name = COALESCE($2, full_name), phone = CASE WHEN $4 THEN $3 ELSE phone END{sets}
      WHERE id = $1 RETURNING *""",
        params,
    ).rows
    return public_user(rows[0])


def list_sessions(user_id, current_id) -> list:
    rows = query(
        """SELECT id, row_number() OVER (ORDER BY created_at, id) AS display_no, ip, user_agent, created_at, last_seen_at FROM sessions
      WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now() ORDER BY created_at DESC""",
        [user_id],
    ).rows
    return [{"id": r["id"], "number": r["display_no"], "ip": r["ip"], "userAgent": r["user_agent"],
             "createdAt": r["created_at"], "current": r["id"] == current_id} for r in rows]


def revoke_session(user_id, session_id) -> None:
    query("UPDATE sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2", [session_id, user_id])


def deactivate_account(user_id, password: str, ip) -> None:
    """Refuses while the user solely owns a company that still has other members."""
    u = query("SELECT password_hash FROM users WHERE id = $1", [user_id]).rows[0]
    if not verify_password(u["password_hash"], password):
        raise bad_request("Password is incorrect")

    def run(db):
        blocking = db.query(
            """SELECT w.name FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
        WHERE m.user_id = $1 AND m.role = 'owner' AND m.status = 'active' AND w.type = 'company' AND w.status <> 'archived'
          AND EXISTS (SELECT 1 FROM workspace_members o WHERE o.workspace_id = w.id AND o.status = 'active' AND o.user_id <> $1)""",
            [user_id],
        )
        if blocking.rowcount:
            raise conflict(f"Transfer ownership of {', '.join(r['name'] for r in blocking.rows)} before deactivating")
        db.query("UPDATE users SET status = 'deactivated' WHERE id = $1", [user_id])
        db.query("UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", [user_id])
        db.query("UPDATE devices SET is_active = false WHERE user_id = $1", [user_id])
        db.query("UPDATE workspace_members SET status = 'removed' WHERE user_id = $1 AND role <> 'owner'", [user_id])
        audit(db, actor_id=user_id, action="user.deactivated", entity_type="user", entity_id=user_id, ip=ip)
    with_tx(run)
