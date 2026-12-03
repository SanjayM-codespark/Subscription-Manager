"""Reminder planning (services/reminders.js)."""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Optional

from app.utils.dates import add_days, today_in

CHANNELS = ["email", "push", "in_app"]
DEFAULT_REMINDER_TIME = "09:00"  # workspaces.reminder_time defaults to this, in the workspace's own timezone


def rule_offsets(db, workspace_id) -> list[int]:
    """Workspace rules if it has any, otherwise system defaults. Returns day offsets, largest first."""
    own = db.query("SELECT days_before FROM reminder_rules WHERE workspace_id = $1 AND is_active ORDER BY days_before DESC", [workspace_id])
    has_own = db.query("SELECT 1 FROM reminder_rules WHERE workspace_id = $1 LIMIT 1", [workspace_id]).rowcount > 0
    if has_own:
        return [r["days_before"] for r in own.rows]
    sys_ = db.query("SELECT days_before FROM reminder_rules WHERE workspace_id IS NULL AND is_active ORDER BY days_before DESC")
    return [r["days_before"] for r in sys_.rows]


def recipients_for(db, renewal) -> list:
    """Active workspace members responsible for a renewal; falls back to the workspace owner."""
    ids = [i for i in (renewal["assigned_user_id"], renewal["owner_user_id"]) if i]
    rows = []
    if ids:
        rows = db.query("SELECT user_id FROM workspace_members WHERE workspace_id = $1 AND status = 'active' AND user_id = ANY($2::uuid[])",
                        [renewal["workspace_id"], ids]).rows
    if not rows:
        rows = db.query("SELECT user_id FROM workspace_members WHERE workspace_id = $1 AND status = 'active' AND role = 'owner'",
                        [renewal["workspace_id"]]).rows
    return list(dict.fromkeys(r["user_id"] for r in rows))


def schedule_for_period(db, period_id, now: Optional[datetime] = None) -> int:
    """Idempotently creates reminder notification rows for a period (one per channel); past dates are skipped."""
    now = now or datetime.now(timezone.utc)
    rows = db.query(
        """SELECT p.id AS period_id, p.period_end, r.*, w.timezone, w.reminder_time
       FROM renewal_periods p
       JOIN renewals r ON r.id = p.renewal_id AND r.workspace_id = p.workspace_id
       JOIN workspaces w ON w.id = p.workspace_id
      WHERE p.id = $1 AND p.status = 'current' AND r.status = 'active'""",
        [period_id],
    ).rows
    if not rows:
        return 0
    r = rows[0]
    today = today_in(r["timezone"], now)
    offsets = rule_offsets(db, r["workspace_id"])
    users = recipients_for(db, r)
    created = 0
    for days in offsets:
        date_ = add_days(r["period_end"], -days)
        if date_ < today:
            continue
        title = f"{r['name']} expires today" if days == 0 else f"{r['name']} expires in {days} day{'' if days == 1 else 's'}"
        vendor = f" ({r['vendor']})" if r["vendor"] else ""
        body = f"{r['name']}{vendor} expires today ({r['period_end']})." if days == 0 else f"{r['name']}{vendor} expires on {r['period_end']}."
        for user_id in users:
            for channel in CHANNELS:
                key = f"rem:{period_id}:{days}:{date_}:{user_id}:{channel}"
                res = db.query(
                    """INSERT INTO notifications(workspace_id, user_id, renewal_id, renewal_period_id, kind, channel, title, body, link, dedupe_key, scheduled_for, next_attempt_at)
           SELECT $1,$2,$3,$4,'reminder',$5,$6,$7,$8,$9, s.at, s.at
             FROM (SELECT GREATEST((($10::date + $11::time) AT TIME ZONE $12), $13::timestamptz) AS at) s
           ON CONFLICT (dedupe_key) DO UPDATE
             SET status = 'pending', attempts = 0, last_error = NULL, locked_at = NULL,
                 scheduled_for = EXCLUDED.scheduled_for, next_attempt_at = EXCLUDED.next_attempt_at
           WHERE notifications.status = 'cancelled'""",
                    [r["workspace_id"], user_id, r["id"], period_id, channel, title, body, f"/renewals/{r['id']}", key, date_,
                     r["reminder_time"], r["timezone"], now],
                )
                created += res.rowcount
    return created


def cancel_pending(db, period_id=None, renewal_id=None) -> None:
    """Cancels not-yet-sent reminders for a period (e.g. completed, cancelled, expiry changed)."""
    db.query(
        """UPDATE notifications SET status = 'cancelled'
      WHERE status IN ('pending') AND kind = 'reminder'
        AND ($1::uuid IS NULL OR renewal_period_id = $1) AND ($2::uuid IS NULL OR renewal_id = $2)""",
        [period_id, renewal_id],
    )


def dismiss_reminders(db, period_id=None, renewal_id=None) -> None:
    """Delivered reminders for a completed/cancelled renewal are marked read so they stop counting as unread."""
    db.query(
        """UPDATE notifications SET read_at = COALESCE(read_at, now())
      WHERE kind = 'reminder' AND channel = 'in_app'
        AND ($1::uuid IS NULL OR renewal_period_id = $1) AND ($2::uuid IS NULL OR renewal_id = $2)""",
        [period_id, renewal_id],
    )


def reschedule_workspace(db, workspace_id) -> None:
    """Re-plans every current period in a workspace (after reminder rules change)."""
    db.query("UPDATE notifications SET status = 'cancelled' WHERE workspace_id = $1 AND kind = 'reminder' AND status = 'pending'", [workspace_id])
    rows = db.query(
        """SELECT p.id FROM renewal_periods p JOIN renewals r ON r.id = p.renewal_id
      WHERE p.workspace_id = $1 AND p.status = 'current' AND r.status = 'active'""",
        [workspace_id],
    ).rows
    for p in rows:
        schedule_for_period(db, p["id"])


def enqueue(db, *, workspaceId, userId, kind, channel, title, body, dedupeKey, renewalId=None, periodId=None, link=None) -> int:
    """Enqueues a one-off notification (completion confirmations, tests). Idempotent per key."""
    res = db.query(
        """INSERT INTO notifications(workspace_id, user_id, renewal_id, renewal_period_id, kind, channel, title, body, link, dedupe_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (dedupe_key) DO NOTHING""",
        [workspaceId, userId, renewalId, periodId, kind, channel, title, body, link, dedupeKey],
    )
    return res.rowcount
