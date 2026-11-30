# Implementation status

_Last updated 2026-10-23._

## Verified
- **Backend: 80/80 tests pass** (`npm test`). **Frontend: 86/86 tests pass** (`npm test -w frontend`). **Production build succeeds** (`npm run build`).
- Migrations apply from a clean database (test DB re-migrates on each run; dev DB at `002`).
- API + Vite proxy smoke-tested manually: health, register, login (httpOnly cookie), `/auth/me`.
- Worker process starts and stops cleanly; dispatch logic is covered by tests with mock providers.

- **Clean install replayed (2026-10-23):** the source was copied without `node_modules`, `.env` or `dist` and the README steps were followed against a new empty database. `npm install` (0 vulnerabilities), `npm run migrate` (001, 002), `npm run seed`, backend 40/40, frontend 21/21, `npm run build`, and an API health check and registration call all passed. The scratch database was dropped afterwards. Note: run the frontend tests from a normal path; an 8.3 short path such as `ADMINI~1` makes Vitest fail to find `setup.js`.

## Implemented
**Sign-up and email verification (2026-10-26):** sign-up requires a phone number (shown in the operator Users list). No session is issued until the email is verified: sign-up shows a "Verify your email" screen, and signing in with an unverified account returns `403 EMAIL_NOT_VERIFIED`, mails a fresh link (at most one per minute) and shows the same screen with a Resend button. `POST /auth/resend-verification-email` answers identically for any address. The API also refuses every route except `/auth/me`, `/auth/logout`, `/auth/resend-verification` and invitation accept for a session whose email is unverified, and the app shows a "Verify your email to continue" screen instead of the dashboard. Registering from an invitation link verifies the invited mailbox. Operator Users and Companies have All / Active / Suspended sections with counts.

**Public site (2026-10-26):** the landing page shows one Sign in (top bar) and one Create account (hero) link and has a real footer. The Privacy Policy and Terms are stored in the database (`legal_pages`, migration 004) and edited by operators under **Platform admin > Legal pages**; the public pages read them from `GET /api/v1/public/legal/:slug`. Text is rendered as plain React text (no HTML), edits are audited (`platform.legal_updated`). The seeded text is still the template wording, so it needs legal review.

**Tables (2026-10-26):** every listing page uses the shared `DataTable` with a real-ID column (copyable), "Showing x–y of N records", server-side pagination (10/25/50/100, default 10), sorting and URL-kept state. See `docs/tables-and-pagination.md` for the contract and the per-page checklist. Verified by 6 backend tests, 15 component tests and a 100-check headless-Chrome run (desktop and phone). Fixed on the way: a page past the end now keeps the true total, and the payments totals query no longer breaks when searching.

Phases 1–9: foundation, schema, auth (Argon2id, server-side sessions, CSRF, lockout, verify/reset, session revocation), workspaces/members/invitations/roles/ownership transfer, categories, renewals with periods and derived expiry condition, transactional completion, manual payments with correction workflow and private receipts, reminder planning + deduplicated queue + worker with retry/backoff and invalid-token cleanup, email templates (HTML + text), FCM provider, dashboard, 7 reports with CSV export, audit log, platform admin area, full React UI for all of it.

## Not verified / known limitations
- **Browser check (2026-10-26):** every customer, public and operator page was loaded in headless Chrome at 1366 px and 390 px wide (52 page views) with a throwaway user. Measured: Montserrat on all elements, no horizontal overflow, no icon-only control without an accessible name, no unlabelled form control, no pictogram text. Screenshots were reviewed for the dashboard, renewal detail (phone), operator overview and landing page. **Not done:** a Playwright E2E suite in the repo (the check script lives outside the project), cross-browser testing (Chrome only), and a manual review of every screenshot.
- **Delivery:** real SMTP (Gmail) was verified with a test email and a reminder sent through the worker queue. A real FCM push to a registered browser was accepted by Google (message id returned); whether it was *displayed* on the desktop was not confirmed by the owner. Without SMTP, emails are only logged and queued reminder emails end as `failed: SMTP is not configured`.
- **PostgreSQL Row-Level Security is not enabled.** Isolation relies on the middleware, workspace-scoped queries, and composite FK/trigger constraints (all tested). RLS would be a worthwhile hardening step.
- **No Redis/BullMQ** by design (Postgres queue).
- **Platform "exceptional support access"** is intentionally not implemented; the operator cannot read tenant data. Operators are separate accounts (own credentials, cookie and sessions); the old `users.is_platform_admin` flag was removed in migration 003.
- Browser alerts: Firebase was removed. The worker releases push-channel rows and the open app polls `/notifications/alerts` and shows them with the Notification API. Backend-tested; the on-screen notification in a real browser is not yet confirmed.
- Hard-purge of archived workspaces/accounts is a documented manual procedure, not an endpoint.
- Registration returns 409 for an existing email (account enumeration trade-off for usability); login and forgot-password do not leak.
- A completion on a long-lapsed renewal opens the next period immediately after the old end date (it may already be in the past); the user can edit the dates.
- Frontend bundle is a single large chunk (no route code-splitting yet); Font Awesome icons are tree-shaken to the ~60 used, Montserrat is self-hosted.
- UI standards (Montserrat, Font Awesome, shared tokens) are documented in `docs/design-system.md` and enforced by `frontend/src/test/design-system.test.jsx`.
- The operator overview hides its System health card and the operator Audit events page is disabled (commented out) at the owner's request.
- Lint config (ESLint) is not set up.
- The dev database still contains throwaway test accounts: `demo@example.com`, `uicheck-*@example.test` (with the company "UI Check Co" and sample renewals). Remove them before using the database for real data.

## Next steps
1. Add a Playwright E2E suite to the repo (the one-off browser check script is not committed); test tablet width and Firefox/Safari.
2. Confirm the browser alert appears on screen (Devices & alerts, then send a test notification).
3. Add RLS as defence in depth; ESLint; CI with `npm audit`.
4. Code-split routes (lazy-load dashboard/charts).

## Subscriptions and Razorpay (added)

- Implemented: plans, per-country prices, paid sign-up, Razorpay orders, signed checkout verification and webhooks, fixed-term lifecycle with grace period, backend entitlement limits, customer Subscription page, admin Plans / Countries / Country pricing / Subscriptions / Transactions / Webhooks / Settings. Details and limits: `docs/subscriptions.md`.
- Verified with a fake Razorpay (118 backend tests, 100 frontend tests, 133 real-Chrome checks). **Not verified:** real Razorpay Checkout and webhook delivery, international payments, refunds started from the admin panel (not built), automatic recurring billing (not built).
- Existing accounts received a complimentary Business subscription in migration 006.

## Free trials (added)

- Implemented: per-plan trial settings, Start Free Trial registration without payment, trial starts at email verification, trial card with Upgrade Now, reminders (email, in-app, browser alert) with history, expiry/grace/suspension policy, one trial per mailbox, operator trials dashboard with extend/suspend/cancel (audited), conversion through the existing Razorpay flow. Details: `docs/free-trials.md`.
- Verified: 25 new backend tests (79 total), 10 new frontend tests (131 total), and a real-Chrome run (desktop and phone width) of the whole customer and operator journey against a scratch database and the real API. **Not verified:** a real Razorpay payment, real SMTP delivery of the new reminder emails, and a displayed browser alert.
- Migration `010_free_trials.sql` must be applied (`python -m app.migrate`) before the API is restarted.
