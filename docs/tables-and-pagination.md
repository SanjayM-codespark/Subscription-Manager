# Tables, record IDs, counts and pagination

One shared implementation serves every listing page. Do not build a table or pager by hand.

## API contract
- Query: `page` (1-based, default 1) and `pageSize` (1–100, default **10**; the UI offers 10, 25, 50, 100). Lists that can be sorted also take `sort` (an allowlisted key) and `order` (`asc`/`desc`); searchable lists take `q`. Invalid values return `400`.
- Response: `{ "success": true, "data": [...], "meta": { "page", "pageSize", "total", "totalPages", "hasNextPage", "hasPreviousPage" } }`. This project uses `pageSize` and `meta` (not `limit` / `pagination`) so existing API consumers keep working; the fields carry the same information.
- `meta.total` is the number of rows matching the current search, filters and workspace, counted by PostgreSQL (`COUNT(*) OVER()`), never the length of the loaded page. For a page past the end the total is still correct (the helper re-reads it), so the client can move to the last valid page.
- Sort keys map to SQL through a fixed allowlist (`orderBy` in `backend/src/utils/pagination.js`); user input is never interpolated. Every sort has a unique tie-breaker (`id`) so pages never repeat or skip rows.
- Small lists that dropdowns also use (`members`, `invitations`, `categories`, `devices`) return the whole list when `page` is absent, and a page with `meta` when it is present.

Backend helpers: `pageQuery`, `optionalPageQuery`, `orderBy`, `pageRows`, `pageMeta`, `likePattern` in `backend/src/utils/pagination.js`.

## Frontend building blocks
| Piece | File | Purpose |
|---|---|---|
| `DataTable` | `components/common/DataTable.jsx` | columns, ID column, loading/empty/error, sort headers (plus a "Sort by" bar on phones), pagination footer |
| `RecordIdCell` | same | the record number; the UUID is in the tooltip |
| `RecordCount` | same | "Showing 21–30 of 248 records" (`matching` when filtered) |
| `TablePagination`, `PageSizeSelector` | same | First, Previous, "Page x of y", Next, Last; rows per page |
| `useListParams` | `hooks/useListParams.js` | page, page size, sort, search and filters kept in the URL (survives detail screens and Back); any change other than the page returns to page 1 |
| `useDebouncedValue` | same | debounced search box |

The page size you choose is remembered (`localStorage`, key `rm.pageSize`) and used by every list.

## Listing-page checklist (verified in headless Chrome at 1366 px and 390 px, plus backend and component tests)
| Page | ID column | Count | Server paging | Search / sort / filters |
|---|---|---|---|---|
| Renewals | yes | yes | yes | search, 5 filters, sort name/expiry/cost |
| Payments | yes | yes | yes | search, dates, method, sort date/renewal/amount |
| Notifications (inbox) | yes | yes | yes | unread filter |
| Reminders: delivery log | yes | yes | yes | status filter |
| Team: members | yes (user ID) | yes | yes | search |
| Team: pending invitations | yes | yes | yes | search |
| Categories | yes | yes | yes | search |
| Audit history (workspace) | yes (numeric) | yes | yes | event type |
| Devices | yes | yes | yes | – |
| Renewal detail: periods and payments | yes | yes | in the browser (bounded per renewal) | – |
| Reports (all 7) | not applicable | yes | in the browser (server caps a report at 10,000 rows) | report filters |
| Security: sessions | yes | yes | in the browser (bounded per user) | – |
| Operator: users | yes | yes | yes | search, sort |
| Operator: companies | yes | yes | yes | search, sort |
| Operator: notification delivery | yes | yes | yes | status, channel, sort |
| Operator: audit events | yes (numeric) | yes | yes | sort |
| Operator: default categories | yes | yes | in the browser (small list) | – |

Not tables, so no ID column: the reminder schedule (a comma-separated list of days; the API does not expose rule rows), and the dashboard's five-item summary lists.

IDs: tables show a **record number** (1, 2, 3 …), returned by the API as `number`. It is a stored column (`seq_no`, migration 005) assigned by a database trigger, so it belongs to the record and does not change when you sort, filter or page. Numbering restarts per scope: per workspace (renewals, payments, members, invitations), per renewal (periods), per user (devices, sessions) and globally for platform records (users, companies, categories, notification deliveries); the workspace audit log uses its numeric log ID. The UUID primary keys are unchanged and are what URLs and API paths use; hovering a number shows the UUID. A failed insert does not use up a number, but a deleted record leaves a gap.
