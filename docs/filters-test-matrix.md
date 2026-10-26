# Filters: what was tested

Run 2026-10-26: backend 80/80, frontend 86/86, headless Chrome 192/192 (desktop 1366 px and phone 390 px).

Each filter was checked for what it must **include and exclude**, against a known data set (6 renewals with different categories, currencies, assignees, statuses and dates, 4 payments, one completed and one cancelled renewal, a read and unread inbox, failed deliveries, a pending invitation, a suspended user and company). Backend: `backend/tests/filters.test.js`. Browser: a throw-away script (not committed) that clicks every filter on every page.

| Page | Filters checked |
|---|---|
| Renewals | search (name, vendor), category, status (Active & cancelled / Active / Cancelled / Archived), expiry (Expired / Upcoming / Renewed), assigned to, expires from, expires to, combinations, kept in the URL after a reload, count text |
| Payments | search (renewal name, reference), method, from, to, combinations; totals follow the filters |
| Notifications | Unread only (on and off) |
| Reminders delivery log | status |
| Team | member search, invitation search, no-match state |
| Categories | search, no-match state |
| Audit history | event type |
| Reports (all 7) | category, status (each report's own values), assigned to, currency, from, to, combinations, Clear filters, switching reports, From-after-To, empty state, CSV export with the same filters |
| Operator users | search (email, phone), Active / Suspended / All tabs with counts |
| Operator companies | search, Active / Suspended / All tabs |
| Operator deliveries | channel, status, both together |

## Defects found and fixed
- **Reports: filters only took effect after pressing "Apply filters".** Changing a dropdown did nothing visible. Filters now apply immediately.
- **Reports: Status did nothing on 5 of 7 reports.** It was silently ignored. Each report now offers only the filters it supports (and its own status values); the API refuses an unsupported filter with a clear message instead of ignoring it.
- **Reports: Status choices were wrong.** They were Active / Cancelled / Completed for every report, so on Renewal history "Active" matched nothing, and cancelled periods could not be selected. History now offers Current / Completed / Lapsed / Cancelled; Cost by category offers Active / Cancelled / Archived.
- **Reports: Currency was free text.** Typing "IN" returned an error. It is now a list of the currencies used in the workspace.
- **Reports: "Clear filters" would not have cleared anything** in the first version of the rewrite (it kept the other filters in the URL); caught by the browser run and fixed.
- **Reports: a From date after the To date** sent a request that failed. It now shows a message and does not call the API.
- Report type and filters are kept in the URL, so a filtered report survives a reload.

## Not changed
- Renewals has no "Clear filters" button; the filters are reset by clearing each field.
- Date fields use the browser's own picker, so the typing order (day-month-year or month-day-year) follows the operating system.
