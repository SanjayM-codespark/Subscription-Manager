# Database schema

Source of truth: `backend/migrations/*.sql` (`001_init.sql`, `002_notification_policy.sql`). Applied by `npm run migrate` (advisory-locked, transactional per file, tracked in `schema_migrations`).

Conventions: UUID keys; `DATE` for date-only fields; `TIMESTAMPTZ` for instants; `NUMERIC(14,2)` for money; `CHAR(3)` currency with a regex `CHECK`; `citext` emails.

| Table | Purpose / key constraints |
|---|---|
| users | unique email; `status`; lockout counters; `is_platform_admin` (only settable from the shell script) |
| sessions | SHA-256 token hash, CSRF token, expiry, revocation |
| password_reset_tokens, email_verification_tokens | hashed, expiring, single-use |
| workspaces | `type personal|company`, timezone, currency, `status active|suspended|archived`, `notification_channels` |
| workspace_members | unique (workspace,user); partial unique index = one active owner |
| workspace_invitations | hashed token, 7-day expiry, one pending invite per email |
| categories | `workspace_id NULL` = system default |
| renewals | `UNIQUE(id, workspace_id)`; trigger rejects foreign-workspace categories; `CHECK expiry >= start`; custom interval iff `frequency='custom'` |
| renewal_periods | FK `(renewal_id, workspace_id)`; unique partial index = one `current` period; unique range |
| payments | FKs `(period, workspace)` and `(renewal, workspace)`; `status confirmed|voided`; `corrects_payment_id` |
| reminder_rules | `workspace_id NULL` = system default offsets |
| notification_preferences | per user per workspace |
| devices | unique token; `is_active` |
| notifications | queue + inbox; unique `dedupe_key`; status machine; attempts/backoff/provider response |
| audit_logs | append-only; kept when workspaces/users are removed (`ON DELETE SET NULL`) |
| system_settings | reserved |

## Retention and deletion
- Archiving a renewal never deletes periods, payments or audit rows.
- Deleting a company **archives** it (members lose access, pending reminders cancelled). Data is retained; a purge procedure (hard delete after the legal retention period, e.g. 7 years for financial records) must be run by the operator as a reviewed manual job. It is intentionally not exposed in the app.
- Account deactivation revokes sessions and devices, removes non-owner memberships, and keeps history. Owners of companies with other members must transfer ownership first.
- Receipts live in `UPLOAD_DIR` (private, served only through the authenticated endpoint); back them up with the database.
