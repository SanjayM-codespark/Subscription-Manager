# Invoice Management

Company workspaces invoice their clients for the renewal services they sell. Everything runs inside this application
(FastAPI backend, PostgreSQL, the existing worker and email pipeline). No outside invoicing service is involved, and no
payment gateway: payments are made outside the system and recorded by staff.

```
Client service (billing cycle = service_renewals row)
  -> draft invoice        staff: New invoice / "Invoice this renewal"; or the worker when automatic invoices are on
  -> review, edit draft   lines, dates, tax rate, discount, wording (PATCH /invoices/{id})
  -> issue                number INV-2026-0001 allocated, seller + customer frozen, PDF rendered and stored
  -> email / reminders    PDF attached by the worker when the email is sent
  -> payments             partial and full; the balance and status follow automatically
  -> (cancel)             owner/admin, only while nothing is paid; the number stays on record
```

## Rules
- **One invoice per billing cycle.** `uq_invoice_items_one_per_cycle` (partial unique index on `invoice_items.service_renewal_id`
  where the line is not voided) makes a second live invoice for the same cycle impossible. `ensure_for_term()` also takes a
  per-term advisory lock, so concurrent or retried reminder jobs wait and reuse the invoice the first one created.
  Cancelling an invoice voids its lines, which frees the cycle for a new invoice.
- **Gapless numbering.** Drafts have no number. Issuing takes the next value from `invoice_number_sequences` (row lock) in the same
  transaction that freezes the invoice and writes its PDF; if anything fails the whole issue rolls back, counter included.
  Format: `{prefix}-{year}-{0001}` (yearly reset) or `{prefix}-{0001}` (never resets). Per workspace.
- **Issued invoices are final.** The `invoices_guard` and `invoice_items_guard` triggers refuse any change to an issued invoice's
  number, dates, parties, amounts, wording or lines. Only payments (amount paid, status) and cancellation change it.
- **Overdue** is computed, not stored: issued / partially paid, past the due date, balance above zero.
- **Tax is configured, never hard-coded** (Invoice settings): `gst` = CGST + SGST within the seller's state, IGST across states
  (seller state vs client state; overridable per draft); `simple` = one tax line with your own label (VAT ...); `none`.
  Each line has its own rate; the default rate fills new lines. Lines are rounded half-up to 2 places and totals are sums of lines.

## Reminders with the invoice attached
The existing reminder schedule (client settings: 30, 15, 7, 3, 1, 0, -1 days by default; negative = overdue) is unchanged.
When the worker sends a client renewal reminder and the workspace has *Attach the issued invoice PDF to reminders* on:
1. it looks up the invoice of that billing cycle;
2. if none exists it follows *Automatic invoices*: `issue` creates and issues one, `draft` prepares a draft for review, `off` does nothing;
3. an issued invoice is attached and the email uses the **Invoice email** wording (System configuration > Reminder emails,
   default subject `Renewal Reminder – {service} – Invoice {invoice_number}`);
4. a draft is never sent: until it is issued the reminder goes out as the plain reminder, which never mentions an invoice;
5. if the invoice or PDF cannot be produced the email is retried with back-off; on the final attempt the plain reminder is sent
   (the error is kept on the notification row). An email that says an invoice is attached always has it attached.

Every email that carried an invoice is recorded in `invoice_email_logs` and shown on the invoice. Staff can also email (and
resend) an issued invoice from its page; those emails ignore the client's reminder opt-out because they are transactional.
The worker job `invoices` (every 15 minutes, also in `run_jobs`) prepares invoices `auto_invoice_days` before expiry.

## PDF
ReportLab (`app/services/invoice_pdf.py`), A4, real text (selectable and searchable), header row repeated on every page,
"Page x of y", DRAFT / CANCELLED watermark. Issued PDFs are stored under `UPLOAD_DIR/invoices/<workspace>/<invoice>.pdf` with a
SHA-256; downloads go through the authenticated API only, and a missing or damaged file is rebuilt from the frozen invoice.

## Permissions
`invoices.read` everyone in the workspace · `invoices.write` owner, admin, manager (create, edit drafts, issue, email, payments) ·
`invoices.manage` owner, admin (cancel issued invoices, invoice settings). Company workspaces only; every query is scoped to the
workspace and a record of another workspace answers 404.

## API (under `/api/v1/workspaces/{workspaceId}`)
| Method | Path | |
|---|---|---|
| GET | `/invoices` | list: `q`, `status` (`draft`/`issued`/`partially_paid`/`paid`/`overdue`/`cancelled`/`unpaid`), `clientId`, `serviceId`, `from`, `to`, `dueFrom`, `dueTo`, `sort`, `order`, `page`, `pageSize` |
| GET | `/invoices/billable-terms?clientId=` | a client's open billing cycles not invoiced yet |
| POST | `/invoices` | create a draft from `termIds` and/or `items` (`issue: true` issues at once) |
| POST | `/service-renewals/{termId}/invoice` | the cycle's invoice (existing, or a new draft / issued with `issue: true`) |
| GET / PATCH | `/invoices/{id}` | details (items, payments, emails, audit history) / edit a draft |
| POST | `/invoices/{id}/issue` · `/cancel` · `/send` | issue · cancel (`reason`) · queue the email (`recipients` optional) |
| GET | `/invoices/{id}/pdf?disposition=inline\|attachment` | the PDF |
| POST | `/invoices/{id}/payments` | record a payment |
| PUT / GET | `/invoices/{id}/payments/{paymentId}/attachment` | proof of payment (PDF, PNG, JPEG) |
| GET / PUT | `/invoice-settings` | seller details, numbering, tax, automation |
| PUT / DELETE / GET | `/invoice-settings/logo` · `/invoice-settings/signature` | images (PNG/JPEG, 512 KB) |

## Database (`alembic/sql/012_invoices.sql`)
`invoice_settings`, `invoice_number_sequences`, `invoices`, `invoice_items`, `invoice_payments`, `invoice_email_logs`, and
`client_notification_logs.invoice_id`. Audit history uses the existing `audit_logs` (`entity_type = 'invoice'`); issue,
payment and cancellation also appear on the client's activity timeline.
