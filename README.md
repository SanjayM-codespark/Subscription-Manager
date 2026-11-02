# Renewal Management System

Multi-tenant SaaS for tracking personal and business renewals (domains, SSL, licences, insurance, contracts, subscriptions).
React + Vite frontend, Express API, PostgreSQL, and a separate background worker for reminders.

```
frontend/   React SPA            backend/   Express API, migrations, tests
worker/     Reminder/dispatch    docs/      architecture, schema, API, setup, deployment, testing
```

## Prerequisites
Node.js 20+ (developed on 24), PostgreSQL 14+ (developed on 18). Redis is **not** required: the `notifications` table is the durable queue.

## Setup (exact commands)

```bash
# 1. install everything (npm workspaces)
npm install

# 2. create databases (once)
psql -U postgres -c "CREATE DATABASE renewal_management;"
psql -U postgres -c "CREATE DATABASE renewal_management_test;"

# 3. configure the API (copy, then edit DATABASE_URL and secrets)
cp backend/.env.example backend/.env

# 4. migrate + seed system categories and default reminder rules
npm run migrate
npm run seed

# 5. (development only) create the demo logins listed below
npm run seed:demo

# 6. run (three terminals)
npm run dev:api      # http://localhost:4300   (health: /health)
npm run dev:worker   # reminder planner + email/push dispatcher
npm run dev:web      # http://localhost:5173   (proxies /api to :4300; override with VITE_PROXY_TARGET)
```

### Demo logins (development only)

`npm run seed:demo` creates these two accounts so you can look around straight after setup:

| Who | Sign in at | Email | Password |
|---|---|---|---|
| Platform admin (operator) | `/platform/login` | `operator@renewmanage.local` | `Operator#Demo2026` |
| Demo customer | `/login` | `demo@example.com` | `Demo#Password2026` |

- The **operator** manages plans, country prices, subscriptions, transactions and System configuration (Razorpay keys). It is not asked to change its password at first sign-in.
- The **demo customer** has a verified email, a Business plan granted without payment, and four sample renewals (one due in 3 days, one overdue). Real customers never get this shortcut: they choose a plan on the landing page and pay.
- The script only creates what is missing. If an account already exists its password is left alone; run `npm run seed:demo -- --reset` to set the passwords above on existing accounts.
- **These passwords are public, so they are for development only.** The script refuses to run when `NODE_ENV=production`. Before going live, delete both accounts and create a real operator with `create-operator` (below).

Create your own platform operator (separate account from customers; only possible from the server shell). A one-time temporary password is printed; it must be changed at first sign-in at `/platform/login`:
`npm run create-operator -w backend -- ops@example.com "Ops Person"` (add `--reset` instead of a name to issue a new temporary password).

### Tests and build
```bash
npm test                      # backend: unit, integration, security, e2e (uses renewal_management_test)
npm test -w frontend          # frontend component tests
npm run build                 # production frontend build -> frontend/dist
```
Backend tests use `TEST_DATABASE_URL` (default `postgres://postgres@localhost:5432/renewal_management_test`), mocked mail, and never send real notifications.

## Email and push
- **Email:** set `SMTP_*` in `backend/.env`. Without SMTP, emails are *logged, not sent*, and queued reminder emails are marked `failed` with "SMTP is not configured".
- **Browser alerts:** no outside service. The worker releases the alert, and the signed-in app polls `GET /api/v1/notifications/alerts` every 30 s and shows it with the browser Notification API. Works while the app is open in any tab; email covers the rest. Enable it under Devices & alerts.

## Documentation
`docs/architecture.md`, `docs/database-schema.md`, `docs/api-documentation.md`, `docs/setup-guide.md`, `docs/deployment-guide.md`, `docs/testing-guide.md`, `docs/filters-test-matrix.md` (every filter, with results), `docs/auth-test-matrix.md` (25-case login/register test results), `docs/tables-and-pagination.md` (tables, IDs, counts, paging), `docs/design-system.md` (fonts, icons, tokens: mandatory UI standards), `docs/implementation-status.md` (current status and known limitations).

## Subscriptions and payments

New customers pick a plan and pay through Razorpay before an account exists. See [docs/subscriptions.md](docs/subscriptions.md) for the plan matrix, the fixed-term billing model, setup (`RAZORPAY_*`, webhook) and the production checklist. Run `npm run migrate -w backend` after pulling.
