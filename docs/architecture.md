# Architecture

Modular monolith plus one worker process.

```
Browser (React SPA) ──/api/v1──► Express API ──► PostgreSQL ◄── Worker (planner + dispatcher)
                                                      │                 │
                                                      │                 ├─► SMTP (Nodemailer)
                                                      └─ notifications  └─► browser alerts (own API)
                                                         table = queue
```

## Request pipeline (tenant isolation)
1. `requireAuth`: session cookie (`sid`, httpOnly, SameSite=Lax, Secure in production) → SHA-256 lookup in `sessions`. State-changing requests must carry the per-session `X-CSRF-Token` (kept in browser memory only).
2. `workspaceAccess(permission)`: resolves `:workspaceId`, requires an **active membership**, evaluates the role permission map (`backend/src/utils/permissions.js`). Non-members receive the same `404` as a missing workspace, so existence never leaks. Suspended workspaces return `403`; archived return `404`.
3. Every service query includes `workspace_id = $ws` and looks records up by `(id, workspace_id)`.
4. Database defence in depth: composite foreign keys `(renewal_id, workspace_id)` on periods, payments, notifications; a trigger rejects another workspace's category; a partial unique index allows one owner per workspace.

Platform operators are a separate identity (own table, credentials, cookie and sessions; migration 003), so customer endpoints never accept an operator session and operator endpoints never accept a customer one. `/platform-admin/*` returns account metadata and aggregates only. There is no support-access backdoor.

## Roles
owner > admin > manager > member. Admins cannot touch owners or equal roles. Plain members are read-only except that they can complete renewals and record payments **for renewals assigned to them**. Ownership changes only through transfer (demote-then-promote inside one transaction).

## Renewal model
`renewals` holds the persisted lifecycle (`active|cancelled|archived`) and the current expiry. `renewal_periods` holds history (`current|completed|lapsed|cancelled`). The expiry *condition* (`upcoming|due_today|expired|renewed`) is derived at query time from the workspace-timezone date. Completion is one transaction: lock renewal → complete period → optional payment → cancel pending reminders → create next period (calendar arithmetic) → update expiry/cost → schedule reminders → audit.

**Month-end policy:** adding N months clamps to the last day of the target month (Jan 31 + 1 month = Feb 28/29). Periods chain as `previous end + 1 day`, so a Jan-31-anchored monthly renewal settles on the 28th/29th after February.

## Notifications
`notifications` is both inbox and queue. `dedupe_key` (unique) makes scheduling idempotent across scheduler runs. Planning creates a row per recipient × channel (email, push, in-app) at 09:00 workspace time. Preferences and workspace channel policy are resolved **at send time**. The worker claims rows with `UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED)`; stale `processing` rows (crashed worker) are recovered after 5 minutes. Transient failures retry with exponential backoff (1, 2, 4, 8 min; 5 attempts), permanent failures and exhausted retries end as `failed` with the error stored. Invalid FCM tokens deactivate the device.

## Why no Redis/BullMQ
Postgres row-locking gives durable, restart-safe, deduplicated jobs with one fewer service. BullMQ can replace the dispatcher later without schema changes.
