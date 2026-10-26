# Setup guide

See the root `README.md` for the exact command sequence. Notes:

- **Windows:** `psql.exe` is under `C:\Program Files\PostgreSQL\<ver>\bin`; add it to PATH or call it by full path.
- **Local auth:** this dev machine accepts passwordless local connections, so `DATABASE_URL=postgres://postgres@localhost:5432/renewal_management`. With a password use `postgres://user:pass@localhost:5432/db`. `.env` files are git-ignored.
- **Environment (backend/.env):** `DATABASE_URL` (required), `APP_URL` (used in email links), `CORS_ORIGINS`, `COOKIE_SECURE`, `SMTP_*`, `MAIL_FROM`, `FIREBASE_SERVICE_ACCOUNT_JSON`, `UPLOAD_DIR`, `MAX_UPLOAD_MB`. The worker reads the same file.
- **Dev email:** with no SMTP the API logs the verification/reset/invitation text, including the link, to the console.
- **Frontend:** `VITE_API_BASE_URL` is only needed when the API is on a different origin; by default `/api` is proxied.
- **Clean install check:** drop and recreate the DB, then `npm run migrate && npm run seed` should apply `001`–`002` with no errors.
- **API port:** the API listens on **4300** (`PORT` in `backend/.env`); the Vite dev server proxies `/api` there (override with `VITE_PROXY_TARGET`). A `502 Bad Gateway` from `localhost:5173/api/...` means the API is not running.
- **Browser push (FCM):** copy `frontend/.env.example` to `frontend/.env` and fill the `VITE_FIREBASE_*` values (Firebase console, Project settings, General, "Your apps", Web app, plus a Web Push certificate key pair for the VAPID key). Restart `npm run dev:web`, then use **Devices & alerts, Enable notifications in this browser**. The server also needs `FIREBASE_SERVICE_ACCOUNT_JSON` in `backend/.env` to send.
- **Operator console:** operators are separate accounts from customers. Create one with `npm run create-operator -w backend -- ops@example.com "Ops Person"` (prints a one-time temporary password). Sign in at `/platform/login` and set a new password (12+ characters) when asked. `/platform` redirects there when signed out.
