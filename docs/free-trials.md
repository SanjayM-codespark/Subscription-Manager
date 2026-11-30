# Free trials without payment details

A plan can offer a free trial. The customer registers without paying, verifies their email and gets the plan's features and
limits for the trial length. Nothing is charged automatically: when the trial ends the customer upgrades (Razorpay, the same
checkout as every other payment) or keeps a read-only account.

```
Landing page -> plan with a trial -> Start Free Trial -> /register?plan=..&interval=..&country=..&trial=1
  -> POST /auth/register-trial   account + 'pending' trial, no Razorpay order, no session
  -> email with a verification link
  -> POST /auth/verify-email     the trial STARTS here (status trialing, dates, reminders planned)
  -> sign in -> dashboard shows the trial -> Upgrade Now -> POST /subscriptions/me/checkout -> /me/verify (existing Razorpay flow)
```

## Design
- **One subscription row.** A trial is a `subscriptions` row with `billing_model = 'trial'`. Paying converts that same row to
  `fixed_term` / `active` (`trial_converted_at`, `paid_started_at`, `paid_ends_at` are set), so entitlements, payments, history and
  the admin screens are shared with paid plans. No second subscription or notification system exists.
- **Server decides everything.** The browser sends only plan, billing period and country. The trial length, the plan's eligibility
  (`trial_enabled`, `trial_countries`), the price and the activation are read from the database.
- **Snapshots.** At sign-up the row stores the promised duration (`trial_days_snapshot`), the plan's limits and features
  (`trial_entitlements`), the country, currency and the quoted price (`price_id`). Editing the plan or its trial later never changes
  a trial that is running. Trial entitlements are those of the chosen plan only: a Professional trial never gets Business features.
- **Timestamps** are stored as `timestamptz` (UTC). The app shows dates in the user's workspace timezone; the remaining-days
  count is whole days, rounded up.

## Admin configuration
Platform admin > Plans > edit plan > **Free trial**: enable, duration in days (1-365), and where it is offered (every priced
country, or only the countries you tick; this is the "trial availability" setting). Platform admin > Subscription settings >
**Free trials**: grace period after a trial (default 0 days), status after grace (`expired` or `suspended`), reminder days before the
end (default 7, 3, 1; the end date itself is always reminded) and follow-up days after it (default 3).

## Statuses
`pending` (registered, email not verified) -> `trialing` -> `grace_period` (only if a grace period is set) -> `expired` or `suspended`
(the policy); `cancelled` and an operator `suspended` are holds. Paying turns the row into `active`.
Access is computed from the dates on every request, and only a stored `trialing` / `grace_period` can ever open access, so a missed
worker run never leaves an expired trial open and a stored `expired` status stays closed whatever the date says. Every status move is
validated in the app (`trial_service.TRANSITIONS`) and again by a database trigger (`guard_trial_transition`).
When access is closed the workspace is read-only (402 `SUBSCRIPTION_REQUIRED` on writes): data is kept, nothing is deleted, and the
customer can still sign in, open Subscription and pay.

## Reminders
Rows in `trial_notifications` (one per reminder, channel and trial end date; a unique key prevents duplicates). Channels: email,
in-app (shown on the trial card, can be dismissed) and browser alert (only if the plan includes alerts and a browser is registered;
delivered through the existing `/notifications/alerts` poll). A reminder dated before the trial started or already in the past is not
planned, so a 2-day trial gets only the useful ones. The worker (`dispatch-trials`, every 15 s) claims due rows with
`FOR UPDATE SKIP LOCKED`, re-checks the subscription, retries failures with back-off (5 attempts, then `failed`; operators can queue
failed ones again) and cancels everything when the customer pays, is held, or the end date changes.
Expiry and planning run in the billing job (`run_lifecycle`, every 15 min; also in `python -m app.run_jobs`).

## Abuse prevention
`trial_history` has one row per mailbox, keyed on a normalised email (lower case, no `+tag`, no dots for Gmail) and cannot be updated
or deleted. A registration is refused (409 `TRIAL_ALREADY_USED`, with the paid flow offered) when that mailbox, or an account that
already holds a subscription, matches. If two registrations race, only the first to verify gets the trial. No device fingerprinting.

## Operators
Platform admin > **Free trials**: totals, active, expiring within 3 days, converted, expired and the conversion rate (converted /
trials that reached an outcome), with filters for status, plan, country, registration date and expiry date. The subscription page shows
the trial, its extensions, reminder history (recipient, channel, scheduled and sent time, status) and payments. Actions need a
reason of at least 5 characters and are written to the audit log: **extend** (1-90 days; an ended trial restarts from today),
**suspend**, **resume**, **cancel**. A suspended or cancelled trial is on hold: a payment cannot lift it (checkout answers 403
`SUBSCRIPTION_ON_HOLD`; a payment that arrives anyway is recorded and flagged, not applied).

## Not covered / decisions to confirm
- Trials are for new registrations only (`/auth/register-trial`). An existing account cannot start a trial from inside the app.
- Reminder wording is code-defined (`email_templates.trial_reminder` / `trial_ended`), not yet editable in the admin panel.
- Upgrading is a one-time fixed-term payment like every other payment here; automatic recurring billing is still not implemented.
- The Razorpay checkout was exercised against the in-memory fake only, as for the rest of the billing code.

## Tests
`backend-fastapi/tests/test_trials.py` (25 tests: 7/14/30-day registration, plan without a trial, no Razorpay order at registration,
verification and login, entitlements and snapshots, remaining days, reminder planning, duplicates, delivery and retries, upgrade, failed
payment, payment after expiry, expiry and grace policy, transitions, duplicate trials, extension, suspension, country pricing,
operator dashboard and plan settings) and `frontend/src/test/trial-ui.test.jsx`.
