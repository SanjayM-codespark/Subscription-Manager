# Testing guide

| Suite | Command | Covers |
|---|---|---|
| Backend (Node test runner, real Postgres test DB, mocked providers) | `npm test` | `dates.test.js` unit (month-end, status, reminder dates); `auth-workspaces` (registration, lockout, reset, CSRF, invitations, roles, ownership transfer, removal); `renewals` (CRUD, filters, completion, one-time, concurrency, reminders, payments, receipts, **cross-tenant attacks**, role matrix, suspension); `notifications` (delivery, retry/backoff, permanent failure, invalid tokens, preferences, worker claims, stale recovery, privacy); `reports-admin` (dashboard totals, CSV injection, operator boundaries); `operators` (separate identity and cookies, forced password change, CSRF, lockout, disabled operators, operator audit trail); `e2e` (register → company → renewal → reminders → test notification → payment → complete → history) |
| Frontend (Vitest + Testing Library) | `npm test -w frontend` | design-system rules (Montserrat only, four weights, icon registry renders, accessible icons, no pictograms); operator sign-in and forced password change; login/registration validation, renewal create/validation, payment form, workspace switching, role-dependent actions, loading/error/empty states |

Tests need `subscription_manager_test` to exist; the helper migrates it automatically. Tests use unique emails, so no truncation is needed. They never contact SMTP.

Not automated: browser-level E2E (no Playwright suite yet) and real SMTP delivery and the on-screen browser notification.
