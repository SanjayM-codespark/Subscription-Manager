# Login and register: 25-case test matrix

Last run 2026-10-26: backend 72/72, frontend 79/79, headless Chrome 46/46 (desktop 1366 px and phone 390 px).

Where each layer lives:
- **API** `backend/tests/auth-screen-cases.test.js` (+ `limiter-probe.mjs`, `auth-workspaces.test.js`, `invitations.test.js`)
- **Form** `frontend/src/test/auth-cases.test.jsx`, `forms.test.jsx`
- **Browser** a throw-away script that starts its own API (port 4310) and Vite (5175) so the dev rate limiter is not used up; it is not committed.

| # | Case | Expected | Result | Covered by |
|---|---|---|---|---|
| 1 | Both fields empty | Both fields reported, nothing sent | Pass | API, Form |
| 2 | Email empty, password entered | Email required | Pass | API, Form |
| 3 | Email entered, password empty | Password required | Pass | API, Form |
| 4 | Valid email, correct password | Signed in, session cookie, no hash returned | Pass | API, Form, Browser |
| 5 | Valid email, wrong password | Generic failure | Pass | API, Form |
| 6 | Unregistered email | Same body and status as case 5 | Pass | API, Form |
| 7 | Invalid email format | Rejected before any lookup | Pass | API (7 formats), Form (4) |
| 8 | Leading/trailing spaces in email | Trimmed on the form and on the server | Pass | API, Form |
| 9 | Uppercase email | Case-insensitive; stored lowercase; duplicate in another case refused | Pass | API, Form |
| 10 | Password case / surrounding spaces | Exact match only | Pass | API |
| 11 | Special characters, spaces, unicode | Accepted as typed, never trimmed | Pass | API, Form |
| 12 | Very long email or password | Email over 254, password over 128: 400; 200 KB body refused; server keeps answering; 128 characters works | Pass | API, Form |
| 13 | SQL injection | 6 payloads in email and password: no session, 400/401; `DROP TABLE` text stored as data; `sort=` injection refused | Pass | API, Browser |
| 14 | HTML / JavaScript input | Stored as text; JSON + `nosniff`; mail escapes it; `<img onerror>` as a name does not run in the browser | Pass | API, Form, Browser |
| 15 | Repeated failed attempts | 5 wrong passwords lock the account for 15 minutes (even the right password); the lock expires. Production limit of 20 attempts per 15 minutes per IP returns 429 with `Retry-After` | Pass | API |
| 16 | Show / hide password | Toggles, keeps the value, labelled | Pass | Form, Browser |
| 17 | Enter key | Submits once; with an empty password it validates instead | Pass | Form, Browser |
| 18 | Forgot password | Same answer for known and unknown email, mail only for real accounts, single-use link, expiry, weak password refused, sessions revoked, old password dead | Pass | API, Form |
| 19 | Back after logout | Old cookie dead; Back shows no protected page; typing the URL redirects to sign-in | Pass after fix (see below) | API, Browser |
| 20 | Session expiry | Expired session gets 401 and the app goes to sign-in; signing in again works | Pass | API, Browser |
| 21 | Rapid repeated clicks | One request; button disabled; 8 parallel logins make 8 separate sessions | Pass | Form, API, Browser |
| 22 | Server or network failure | "Cannot reach the server" / "Something went wrong"; never a success; retry possible | Pass | Form, Browser (offline mode) |
| 23 | Slow connection | Disabled button with a spinner while waiting; a timeout becomes a message you can retry from | Pass (the 20 s timeout is covered by a unit test, not waited out) | Form, Browser (2.5 s delay) |
| 24 | Mobile screen and keyboard | Tab order is email, password, eye, Sign in, Forgot; controls at least 36 px tall; no horizontal scroll; every control named; errors announced with `role=alert` | Pass | Form, Browser (390 px) |
| 25 | Another tenant's data | Every route and ID returns 404, identical to a random ID; lists count only your rows; an operator session is not a customer session | Pass | API |

## Defects found by this run
- **Case 19, fixed:** after signing out, the browser's Back button could restore the old signed-in screen from its back/forward cache. The app now re-checks the session when a page is restored from that cache, so a signed-out user lands on the sign-in page.

## Observations, not changed
- **Lockout wording (case 15):** while locked, the message says the account is temporarily locked, which is shown only for real accounts. It tells an attacker that the address exists, but only after 5 failed tries on it. Using the generic message instead would hide that, at the cost of confusing real users; say if you want it.
- **Rate limit is per IP and in memory:** several users behind one office IP share the 20-per-15-minutes budget, and the counter resets when the API restarts or runs on more than one server. Use a shared store (Redis) before running several API servers.
