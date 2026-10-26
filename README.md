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

# 5. run (three terminals)
npm run dev:api      # http://localhost:4300   (health: /health)
npm run dev:worker   # reminder planner + email/push dispatcher
npm run dev:web      # http://localhost:5173   (proxies /api to :4300; override with VITE_PROXY_TARGET)
```

Optional: create a platform operator (separate account from customers; only possible from the server shell). A one-time temporary password is printed; it must be changed at first sign-in at `/platform/login`:
`npm run create-operator -w backend -- ops@example.com "Ops Person"` (add `--reset` instead of a name to issue a new temporary password).

### Tests and build
```bash
npm test                      # backend: unit, integration, security, e2e (uses renewal_management_test)
npm test -w frontend          # frontend component tests
npm run build                 # production frontend build -> frontend/dist
```
Backend tests use `TEST_DATABASE_URL` (default `postgres://postgres@localhost:5432/renewal_management_test`), mocked mail/FCM, and never send real notifications.

## Email and push
- **Email:** set `SMTP_*` in `backend/.env`. Without SMTP, emails are *logged, not sent*, and queued reminder emails are marked `failed` with "SMTP is not configured".
- **Push (FCM):** set `FIREBASE_SERVICE_ACCOUNT_JSON` (server side only). Mobile apps register tokens via `POST /api/v1/devices`.

## Documentation
`docs/architecture.md`, `docs/database-schema.md`, `docs/api-documentation.md`, `docs/setup-guide.md`, `docs/deployment-guide.md`, `docs/testing-guide.md`, `docs/filters-test-matrix.md` (every filter, with results), `docs/auth-test-matrix.md` (25-case login/register test results), `docs/tables-and-pagination.md` (tables, IDs, counts, paging), `docs/design-system.md` (fonts, icons, tokens: mandatory UI standards), `docs/implementation-status.md` (current status and known limitations).
