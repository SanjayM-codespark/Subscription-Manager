# API reference (`/api/v1`)

**Envelope.** Success: `{ "success": true, "data": …, "meta"?: { page, pageSize, total, totalPages } }`. Error: `{ "success": false, "error": { "code", "message", "details"? } }`. Codes: `BAD_REQUEST`(400, `details` = field→message), `UNAUTHORIZED`(401), `FORBIDDEN`(403), `NOT_FOUND`(404, also for other tenants' data), `CONFLICT`(409), `PAYLOAD_TOO_LARGE`(413), `RATE_LIMITED`(429), `INTERNAL`(500, no internals leaked).

**Auth.** Cookie `sid` (httpOnly). All non-GET authenticated requests need header `X-CSRF-Token` (returned by `POST /auth/login` and `GET /auth/me`). Request schemas are the Zod schemas in each `routes.js` (single source of truth); money is a decimal string/number with ≤2 decimals, dates are `YYYY-MM-DD`.

Permission column: **any** = any active member; roles listed are the minimum set; **assignee** = plain members only on renewals assigned to them.

## Auth: `/auth`
| Method & path | Auth | Body → result |
|---|---|---|
| POST `/register` | none, rate-limited | `{email,password(≥10),fullName,timezone?,currency?}` → 201 `{user}`; creates personal workspace, sends verification email |
| POST `/verify-email` | none | `{token}` → `{verified}` |
| GET `/invitation-preview?token=` | none, rate-limited, token-gated | → `{email,role,workspaceName,inviter,hasAccount}` so a new person can register with the invited address |
| POST `/login` | none, rate-limited | `{email,password}` → `{user,csrfToken}` + cookie. 5 failures lock the account 15 min |
| POST `/logout` | session | revokes session |
| GET `/me` | session | `{user,csrfToken}` |
| POST `/forgot-password` | none | `{email}` → always the same 200 |
| POST `/reset-password` | none | `{token,password}` single-use, 1 h; revokes all sessions |
| POST `/change-password` | session | `{currentPassword,newPassword}`; revokes other sessions |
| PATCH `/profile` | session | `{fullName?,phone?}` |
| GET/DELETE `/sessions[/:id]` | session | list / revoke |
| POST `/deactivate` | session | `{password}` |

## Workspaces: `/workspaces`
| Method & path | Permission |
|---|---|
| GET `/` · POST `/` `{name,timezone,currency,profile?}` (verified email) | session |
| POST `/invitations/accept` `{token}` | session (email must match invite; accepting also verifies that email, since the invite proved the mailbox) |
| GET/PATCH/DELETE `/:id` | any / owner·admin / owner |
| POST `/:id/transfer-ownership` `{userId}` | owner |
| GET `/:id/members` · PATCH/DELETE `/:id/members/:userId` · POST `/:id/leave` | any · owner·admin (rank rules) · any |
| GET/POST `/:id/invitations` · DELETE `/:id/invitations/:invId` | owner·admin |

## Data: `/workspaces/:workspaceId/…`
| Path | Notes / permission |
|---|---|
| GET/POST `/categories`, PATCH/DELETE `/categories/:id` | read any · write owner·admin·manager (system categories immutable) |
| GET `/renewals?q&categoryId&status&condition&assignedUserId&expiryFrom&expiryTo&sort=expiry|name|cost|created&order&page&pageSize` | any |
| POST `/renewals` · PATCH `/renewals/:id` · POST `/renewals/:id/cancel|archive` · POST `/renewals/bulk` `{ids,action}` | owner·admin·manager |
| GET `/renewals/:id` · GET `/renewals/:id/periods` · GET `/renewals/:id/payments` | any |
| POST `/renewals/:id/complete` `{payment?,nextCost?}` | owner·admin·manager·**assignee**. Returns `{renewal,completedPeriodId,nextPeriodId,payment}` |
| POST `/renewals/:id/payments` `{periodId?,amount,currency?,paymentDate,method,transactionRef?,notes?}` | owner·admin·manager·**assignee** |
| GET `/payments` `?renewalId&from&to&method&currency&includeVoided` → `{items,totals[per currency]}` · GET `/payments/:id` | any |
| POST `/payments/:id/correct` `{…fields,reason}` | voids the original, links the replacement; same roles as record |
| PUT `/payments/:id/receipt` (raw `application/pdf|image/png|image/jpeg`, ≤5 MB, content sniffed) · GET `/payments/:id/receipt` | write roles · any member |
| GET `/dashboard` | any |
| GET `/reports/:type?format=json|csv&from&to&categoryId&status&assignedUserId&currency` | any; types: `upcoming expired history payments-monthly cost-by-category completions employee-assignments`(company only). CSV is formula-injection safe and audited |
| GET `/audit-logs?action&page` | owner·admin |
| GET/PUT `/reminder-rules` `{days[],channels?{email,push},time?"HH:MM"}` (time of day in the workspace timezone, default 09:00) | read any · write owner·admin (re-plans reminders) |
| GET/PUT `/notification-preferences` `{emailEnabled,pushEnabled}` | any (own) |
| POST `/notifications/test` · GET `/notifications/deliveries` | any (own test) · owner·admin |

## User-scoped
`GET /notifications?unread&page`, `POST /notifications/:id/read`, `POST /notifications/read-all`; `GET/POST /devices` `{platform:android|ios|web,token}`, `PUT/DELETE /devices/:id` (tokens are never echoed back).

## Platform operator: `/platform-admin` (operator sessions only)
Operators are separate accounts (table `operators`) with their own cookie `osid`, CSRF token, 8-hour sessions, lockout (5 failures / 15 min) and 12-character minimum password. A customer session is never accepted here, and an operator session is never accepted on customer routes. Until the temporary password is changed every route except the four below returns `403 PASSWORD_CHANGE_REQUIRED`.

| Method & path | Notes |
|---|---|
| POST `/auth/login` | `{email,password}` → `{operator,csrfToken}` + `osid` cookie |
| GET `/auth/me` · POST `/auth/logout` | session |
| POST `/auth/change-password` | `{currentPassword,newPassword}`; revokes the operator's other sessions |

Console routes:
`GET /stats`, `GET /users`, `PATCH /users/:id/status`, `GET /workspaces`, `PATCH /workspaces/:id/status` (suspend/reactivate, audited), `GET /notifications` (delivery diagnostics, no content), `GET /audit`, `GET /config`, `POST|PATCH /config/categories`, `PUT /config/reminder-days`.

## Health
`GET /health` (outside `/api/v1`) → `{status:"ok"}` or 503.
