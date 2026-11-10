# Subscription Manager

Multi-tenant SaaS for tracking personal and business renewals (domains, SSL, licences, insurance, contracts, subscriptions).
React + Vite frontend, Python/FastAPI API, PostgreSQL, and a separate background worker for reminders.

```
frontend/         React SPA
backend-fastapi/  FastAPI API, worker, migrations (Alembic), admin scripts, tests   (see its README)
docs/             architecture, schema, API, setup, deployment, testing
```

## Prerequisites
Python 3.12+, Node.js 20+ (frontend only), PostgreSQL 14+. Redis is **not** required: the `notifications` table is the durable queue.

## Setup

```bash
npm install                                   # frontend dependencies
psql -U postgres -c "CREATE DATABASE subscription_manager;"

cd backend-fastapi
python -m venv .venv && .venv\Scripts\activate    # PowerShell: .venv\Scripts\Activate.ps1
pip install -r requirements.txt
copy .env.example .env                        # first time only; edit DATABASE_URL and secrets
python -m app.migrate                         # schema
python -m app.cli.seed                        # system categories + default reminder rules
python -m app.cli.seed_demo                   # (development only) demo logins below

python -m app.serve                           # API   http://localhost:4300  (Swagger: /docs, health: /health)
python -m app.worker                          # second terminal: reminder planner + dispatcher
npm run dev:web                               # third terminal (repo root): http://localhost:5173
```

### Demo logins (development only)

| Who | Sign in at | Email | Password |
|---|---|---|---|
| Platform admin (operator) | `/platform/login` | `operator@renewmanage.local` | `Operator#Demo2026` |
| Demo customer | `/login` | `demo@example.com` | `Demo#Password2026` |

- The demo customer has a verified email, a Business plan granted without payment and four sample renewals. Real customers choose a plan and pay.
- `python -m app.cli.seed_demo --reset` sets these passwords on existing accounts. The script refuses to run when `NODE_ENV=production`; before going live delete both accounts.
- Create a real operator (shell only; a one-time temporary password is printed and must be changed at first sign-in): `python -m app.cli.create_operator ops@example.com "Ops Person"` (`--reset` instead of a name issues a new one).

### Tests and build
```bash
cd backend-fastapi && pytest   # 47 backend tests on a disposable database
npm test -w frontend           # frontend component tests
npm run build                  # production frontend build -> frontend/dist
```

## Email and push
- **Email:** set `SMTP_*` in `backend-fastapi/.env`. Without SMTP, emails are *logged, not sent*, and queued reminder emails are marked `failed` with "SMTP is not configured".
- **Browser alerts:** no outside service. The worker releases the alert, and the signed-in app polls `GET /api/v1/notifications/alerts` every 30 s and shows it with the browser Notification API. Works while the app is open in any tab; email covers the rest. Enable it under Devices & alerts.

## Documentation
`docs/architecture.md`, `docs/database-schema.md`, `docs/api-documentation.md`, `docs/setup-guide.md`, `docs/deployment-guide.md`, `docs/testing-guide.md`, `docs/filters-test-matrix.md` (every filter, with results), `docs/auth-test-matrix.md` (25-case login/register test results), `docs/tables-and-pagination.md` (tables, IDs, counts, paging), `docs/design-system.md` (fonts, icons, tokens: mandatory UI standards), `docs/implementation-status.md` (current status and known limitations).

## Subscriptions and payments

New customers pick a plan and pay through Razorpay before an account exists. See [docs/subscriptions.md](docs/subscriptions.md) for the plan matrix, the fixed-term billing model, setup (`RAZORPAY_*`, webhook) and the production checklist. Run `python -m app.migrate` (in `backend-fastapi`) after pulling.
