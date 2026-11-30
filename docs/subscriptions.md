# Subscriptions, country pricing and Razorpay

## What was built

New customers choose a plan, pay with Razorpay, and only then get an account. There is no free public sign-up.
Existing accounts were given a complimentary Business subscription so nothing broke.

```
Landing page -> pick country -> plans -> Choose plan -> /register?plan=..&interval=..&country=..
  -> POST /auth/register-pending   (pending record + server quote, no user yet)
  -> POST /payments/create-order   (Razorpay order for the stored, re-validated price)
  -> Razorpay Checkout (in the browser)
  -> POST /payments/verify         (signature + payment read back from Razorpay + amount/currency/order check)
  -> account, personal workspace and subscription created in ONE transaction
  -> receipt + email-verification link -> /checkout/success -> Continue to Login
Webhooks (/payments/webhook) reconcile the same way, so a customer who closes the tab is still activated.
```

## Billing model: fixed-term, not automatic recurring

**Decision.** Customers pay for one month or one year and pay again to renew. Nothing renews automatically.
The admin panel labels these subscriptions "Fixed-term". The schema has room for `recurring` (`billing_model`,
`provider_subscription_id`), but it is **not implemented** and is not claimed.

**Why.** Razorpay's Subscriptions API needs a Razorpay *plan* per currency and amount, works with a mandate
(card, UPI AutoPay, eMandate) and is limited in which countries and currencies it supports. A per-country price table
with an unknown set of enabled currencies cannot be mapped onto it safely. Orders work for any currency the merchant
account has enabled. Moving a market to real recurring billing is a separate piece of work once the account's
eligibility is confirmed.

Renewal reminders: an email 7 and 1 day before the term ends (configurable), an "ended" email, and in-app banners.

## Access policy

| Situation | Access |
|---|---|
| Paid term running | Full |
| Cancelled | Full until the term ends (no refund, can be undone) |
| Term ended, inside the grace period (default 3 days) | Full, with a warning ("past due") |
| After grace, or a cancelled term that ended | **Read-only**: data stays visible, nothing can be added or changed, paid features and reminders are off. Nothing is deleted. |
| No subscription (e.g. an invited member's own personal workspace) | Read-only for that workspace |
| Pending registration | Cannot sign in (no user exists) |

Access is computed from dates on every request, so a missed worker run never leaves an expired account open.
A **company workspace is paid for by its owner**; members see the owner's plan. A plan change takes effect today and the
unused part of the old term is not refunded.

## Plan matrix (starting values, all editable in Platform admin)

| | Starter | Professional | Business |
|---|---|---|---|
| Audience | personal | personal | business |
| Active renewals per workspace | 15 | 100 | 1000 |
| Custom categories | 3 | 25 | unlimited |
| Company workspaces you own | none | none | 5 |
| Team members per company | n/a | n/a | 25 |
| Cost, payment, completion, assignment reports | no | yes | yes |
| CSV export | no | yes | yes |
| Custom reminder schedule | no (default schedule) | yes | yes |
| Browser alerts for reminders | no | yes | yes |
| Workspace audit history | no | no | yes |

Only features that exist in the application are listed. "Expanded history" and "dashboard analytics" were not made plan
features because the application has one history view and one dashboard, so there is nothing to withhold.
The numbers and feature flags live in `subscription_plans.limits` / `.features`; the meaning of each key is defined once in
`backend/src/services/entitlements.js`, and the pricing cards are generated from the stored values.
Free trials are optional per plan and described in `docs/free-trials.md`.

### Starting prices (placeholders to be confirmed by the business)

| Market | Currency | Starter /mo, /yr | Professional /mo, /yr | Business /mo, /yr | Tax |
|---|---|---|---|---|---|
| India (default) | INR | 149, 1499 | 399, 3999 | 999, 9999 | included, note only |
| United States | USD | 2.99, 29.99 | 7.99, 79.99 | 19.99, 199.99 | not included, note only |
| United Kingdom | GBP | 2.49, 24.99 | 6.49, 64.99 | 15.99, 159.99 | included, note only |

These are explicit rows in `plan_prices`; nothing is converted from another currency. Tax wording and the optional rate are
set per country (`billing_markets`). With a rate set and a tax-exclusive price, tax is added and the customer is charged the
total; the amounts and the total are stored on the transaction. **Check the tax treatment with an accountant before launch.**

## Country detection

The landing page has no country picker. In the browser it asks `https://api.country.is/` once per session for the visitor's country
and shows that country's plans in its currency. That service therefore sees the visitor's IP address; a failed or slow lookup
(more than 4 seconds) is skipped. The country is then carried in the plan link (`/register?plan=..&country=..`), so the registration
page shows the same price and the country as plain text.

If the visitor's country has no market, or its market has no price for any published plan, the **default market, the United States,**
is shown with a note ("not priced for XX yet, so these are United States prices"). The same happens when the lookup fails. A plan with
no price in the shown market says "Not available"; it never shows 0. The setting `unsupportedCountryBehavior = unavailable` turns the
fallback into a "not available in your country" message. Migration 007 makes the United States the default market.
Browser language and timezone are not used.

## Security properties (each is covered by a test)

- The browser never supplies a price. It sends the plan, period and country; `expectedTotalMinor` only detects a stale
  price (409 `PRICE_CHANGED`, with the new quote).
- Amounts are integers in minor units with an explicit currency; zero-decimal currencies such as JPY are handled.
- The order amount comes from the stored quote, re-validated against the live price before the order is created.
- Checkout signature: HMAC-SHA256 of `order_id|payment_id` with the key secret, compared in constant time. The payment is
  then fetched from Razorpay and its order, amount, currency and status are checked. An authorized payment is captured for
  the stored amount before anything is activated.
- Webhook signature: HMAC-SHA256 of the exact raw body (the route reads the raw bytes before JSON parsing). Bad signatures are
  refused and not stored. `payment_webhook_events` has a unique `(provider, event_id)`, so retries do nothing twice.
- One database transaction creates the user, workspace, subscription and marks the payment paid. A late
  `payment.failed` can never undo a success. `provider_payment_id` is unique, so one payment cannot serve two orders.
- Receipt and failure emails are claimed with a timestamp first, so a retried webhook sends one email.
- Transactions are immutable (database trigger): price, currency, plan snapshot and order id cannot change and rows cannot be
  deleted. Price edits affect new quotes only.
- A pending registration keeps the password only as an Argon2 hash and erases it when the registration expires.
- The key secret and webhook secret exist only on the server (encrypted in the database, or in the environment). The public key id is returned
  by the API with each order, so the frontend needs no Razorpay configuration. Card data never touches this app
  (Razorpay Checkout handles it); only method, network, last four digits, bank, wallet and a masked UPI id are stored.

## Entitlements are enforced by the API

`workspaceAccess` loads the workspace owner's entitlements into `req.workspace.entitlements` and refuses every write with
**402 `SUBSCRIPTION_REQUIRED`** when the subscription does not allow changes. Other 402 codes: `PLAN_LIMIT_REACHED`,
`FEATURE_NOT_AVAILABLE`. Limits are checked under a row lock, so parallel requests cannot pass them together.
Enforced: active renewals, custom categories, company workspaces, members (invitations and acceptance), advanced reports,
CSV export, audit history, custom reminder rules, browser alerts and reminder delivery.
`GET /workspaces/:id/entitlements` returns the plan, mode, limits and usage for the UI banner and the Subscription page.

## Database (migration `006_subscriptions.sql`, additive)

`billing_markets`, `subscription_plans`, `plan_prices` (unique active price per plan/country/period; currency must equal the
market's), `pending_registrations`, `subscriptions` (one per user), `subscription_transactions`, `subscription_refunds`,
`subscription_events` (history, with dedupe keys), `payment_webhook_events`. The migration also seeds three plans, three
markets, their prices, and a complimentary Business subscription for every existing user.

## API

Public: `GET /public/pricing?country=IN`, `GET /public/plans`, `GET /public/markets`,
`POST /auth/register-pending`, `POST /payments/create-order`, `POST /payments/requote`, `POST /payments/verify`,
`POST /payments/status`, `POST /payments/webhook` (Razorpay only; signed).
The create-order, requote, verify and status calls are authorised by the `registrationId` + `resumeToken` returned by
`register-pending` (a wrong pair answers 404).
`POST /auth/register` now only works with a valid team invitation for that email (otherwise 403 `PLAN_REQUIRED`).

Customer (signed in): `GET /subscriptions/me`, `GET /subscriptions/me/history`, `GET /payments/me`,
`POST /subscriptions/me/checkout` (renew, upgrade, change plan), `POST /subscriptions/me/verify`,
`POST /subscriptions/me/cancel`, `POST /subscriptions/me/resume`, `GET /workspaces/:id/entitlements`.

Platform admin (operator session; paths are under `/platform-admin/billing`, following the existing operator prefix rather
than a new `/admin`): `overview`, `catalog`, `countries` (the country list with each currency), `plans` (CRUD; a plan is saved together with its country prices in `prices`), `markets` and `prices` (CRUD, API only: the admin screens do not need them), `subscriptions`, `subscriptions/:id`,
`transactions` (filters: q, status, planId, country, currency, userId, type, from, to; sort; page), `transactions/:id`,
`transactions/export.csv`, `webhooks`, `webhooks/:id`, `settings` (GET/PUT). Razorpay keys: `GET/PUT/DELETE /platform-admin/config/razorpay` and `POST /platform-admin/config/razorpay/test`. Lists return `meta` with `total`, pages and
`counts`; the transaction list also returns `totals` per currency (gross, refunded, net, tax).

## Setup

1. `npm run migrate -w backend` (adds the tables and the complimentary subscriptions for existing users).
2. Razorpay keys are entered in **Platform admin > System configuration > Razorpay payments**: Key ID (`rzp_test_...` while testing), Key Secret and, once the
   webhook exists, the webhook secret. The secrets are write-only: stored encrypted (AES-256-GCM) in the database, never returned by the API, never logged, and
   the audit entry records only which fields changed. "Test connection" makes a read-only call to Razorpay (no order, no money) to check the keys.
   This needs `SETTINGS_ENCRYPTION_KEY` (any long random text) in `backend/.env`; without it the screen explains this and refuses to save. Keep it private:
   if it is lost or changed, the saved secrets must be entered again. The `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and `RAZORPAY_WEBHOOK_SECRET` environment
   variables still work as a fallback when nothing is saved in the admin panel; keys saved there take precedence.
3. Webhook: Razorpay Dashboard > Settings > Webhooks > add `https://<public-api-host>/api/v1/payments/webhook`, set a secret (the same value as
   `RAZORPAY_WEBHOOK_SECRET`) and tick `payment.authorized`, `payment.captured`, `payment.failed`, `order.paid`, `refund.created`,
   `refund.processed`, `refund.failed`. For local development expose the API with a tunnel (for example ngrok).
4. Run the worker (`npm run dev:worker`): it sends expiry reminders, ends terms and clears unpaid registrations.
5. Use Razorpay's test cards/UPI; no real money moves in test mode.

## Before going live (merchant account and configuration still needed)

- Confirm in the Razorpay Dashboard which **currencies** are enabled for your account. INR works on a standard account; USD, GBP and
  others need **International Payments** enabled and approved. A market whose currency is not enabled will fail at order creation,
  so keep it inactive until approved.
- Confirm settlement currency and fees for international cards, and any KYC/FEMA/GST obligations.
- Switch to live keys (`rzp_live_...`), create the live webhook with its own secret, set `COOKIE_SECURE=true`, `APP_URL` to the public HTTPS site and
  `CORS_ORIGINS`.
- Serve the site over HTTPS; allow `https://checkout.razorpay.com` for scripts and frames if you add a Content-Security-Policy.
- Replace the placeholder prices and review tax wording; review the Terms/Privacy text (it should cover payments and refunds).
- Decide the refund process. Refunds are made in the Razorpay Dashboard; the webhook records them and marks transactions
  refunded / partially refunded. There is no refund button in the admin panel and a refund does not end a subscription automatically.
- Create a real operator account and remove the temporary one.

## What is verified and what is not

Verified by automated tests with an in-memory Razorpay fake (no network, no money): everything in the security list above,
pricing, sign-up, retries, duplicates, webhooks (including duplicates, out-of-order, refunds), lifecycle, limits, admin lists,
filters, totals, CSV and authorization. Verified in real Chrome (desktop and mobile) with the fake provider behind a stubbed
Checkout window: the whole customer and admin journey.
**Not verified:** a payment through the real Razorpay Checkout and real webhook delivery, international payments, real
card or UPI behaviour, recurring billing (not implemented) and admin-initiated refunds (not implemented). These need your Razorpay
test keys and, for international payments, merchant approval.
