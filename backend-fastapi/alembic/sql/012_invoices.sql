-- 012_invoices: invoices our company issues to its clients for the services they renew (company workspaces only).
-- Everything is generated inside this application: no outside invoicing service.
--
-- Rules the schema itself enforces:
--   * one live invoice per renewal billing cycle (a service_renewals row): a partial unique index on invoice_items,
--     so retried or concurrent reminder jobs can never create a second invoice for the same cycle;
--   * invoice numbers are unique per workspace and come from invoice_number_sequences inside the issuing transaction
--     (a failed issue rolls the counter back, so the numbering has no gaps);
--   * an issued invoice cannot be changed: triggers refuse edits to its numbers, dates, parties and amounts, and to its items.

-- ------------------------------------------------------------ settings
-- One row per workspace: the seller details printed on the invoice, numbering, tax and the automation switches.
-- No row = the defaults below.
CREATE TABLE invoice_settings (
  workspace_id        uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  company_name        text,
  address             text,
  city                text,
  state               text,
  state_code          text,
  postal_code         text,
  country             text,
  phone               text,
  email               citext,
  website             text,
  gstin               text,
  pan                 text,
  logo_data           bytea,
  logo_type           text CHECK (logo_type IN ('image/png','image/jpeg')),
  signature_data      bytea,
  signature_type      text CHECK (signature_type IN ('image/png','image/jpeg')),
  signatory_name      text,
  signatory_title     text,
  number_prefix       text NOT NULL DEFAULT 'INV' CHECK (number_prefix ~ '^[A-Za-z0-9/_-]{1,12}$'),
  number_padding      integer NOT NULL DEFAULT 4 CHECK (number_padding BETWEEN 1 AND 8),
  number_reset        text NOT NULL DEFAULT 'yearly' CHECK (number_reset IN ('yearly','never')),
  default_due_days    integer NOT NULL DEFAULT 15 CHECK (default_due_days BETWEEN 0 AND 365),
  -- gst: CGST+SGST within the seller's state, IGST across states. simple: one tax line called tax_label (VAT, Sales tax ...). none: no tax.
  tax_mode            text NOT NULL DEFAULT 'gst' CHECK (tax_mode IN ('gst','simple','none')),
  tax_label           text NOT NULL DEFAULT 'Tax',
  default_tax_rate    numeric(5,2) NOT NULL DEFAULT 18.00 CHECK (default_tax_rate BETWEEN 0 AND 100),
  payment_terms       text,
  bank_details        text,
  terms_conditions    text,
  footer_note         text,
  -- off: staff create invoices by hand. draft: the system prepares a draft for review. issue: the system issues it.
  auto_invoice        text NOT NULL DEFAULT 'off' CHECK (auto_invoice IN ('off','draft','issue')),
  auto_invoice_days   integer NOT NULL DEFAULT 30 CHECK (auto_invoice_days BETWEEN 0 AND 365),
  attach_to_reminders boolean NOT NULL DEFAULT true,
  updated_by          uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at          timestamptz NOT NULL DEFAULT now()
);

-- The last number used, per workspace, prefix and period ('2026', or 'all' when numbering never resets).
-- INSERT ... ON CONFLICT DO UPDATE takes a row lock, so two invoices issued at once get consecutive numbers.
CREATE TABLE invoice_number_sequences (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  prefix       text NOT NULL,
  period       text NOT NULL,
  last_value   bigint NOT NULL CHECK (last_value >= 1),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, prefix, period)
);

-- ------------------------------------------------------------ invoices
CREATE TABLE invoices (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id      uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id         uuid NOT NULL,
  invoice_number    text,              -- assigned when the invoice is issued; drafts have none
  invoice_type      text NOT NULL DEFAULT 'tax_invoice' CHECK (invoice_type IN ('tax_invoice','invoice','proforma')),
  status            text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','issued','partially_paid','paid','cancelled')),
  invoice_date      date NOT NULL,
  due_date          date NOT NULL,
  currency          char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  tax_mode          text NOT NULL CHECK (tax_mode IN ('gst','simple','none')),
  tax_label         text NOT NULL DEFAULT 'Tax',
  supply_type       text NOT NULL DEFAULT 'intra' CHECK (supply_type IN ('intra','inter')),
  place_of_supply   text,
  subtotal          numeric(14,2) NOT NULL DEFAULT 0 CHECK (subtotal >= 0),
  discount_total    numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_total >= 0),
  taxable_amount    numeric(14,2) NOT NULL DEFAULT 0 CHECK (taxable_amount >= 0),
  cgst_amount       numeric(14,2) NOT NULL DEFAULT 0 CHECK (cgst_amount >= 0),
  sgst_amount       numeric(14,2) NOT NULL DEFAULT 0 CHECK (sgst_amount >= 0),
  igst_amount       numeric(14,2) NOT NULL DEFAULT 0 CHECK (igst_amount >= 0),
  tax_total         numeric(14,2) NOT NULL DEFAULT 0 CHECK (tax_total >= 0),
  grand_total       numeric(14,2) NOT NULL DEFAULT 0 CHECK (grand_total >= 0),
  amount_paid       numeric(14,2) NOT NULL DEFAULT 0 CHECK (amount_paid >= 0),
  notes             text,
  payment_terms     text,
  terms_conditions  text,
  customer_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,   -- the client's billing details as printed
  company_snapshot  jsonb,                                -- our details as printed, frozen when issued
  origin            text NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual','auto')),
  pdf_path          text,
  pdf_sha256        text,
  pdf_generated_at  timestamptz,
  issued_at         timestamptz,
  issued_by         uuid REFERENCES users(id) ON DELETE SET NULL,
  cancelled_at      timestamptz,
  cancelled_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  cancel_reason     text,
  created_by        uuid REFERENCES users(id) ON DELETE SET NULL,   -- NULL = created by the system
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  seq_no            bigint NOT NULL,
  CHECK (due_date >= invoice_date),
  CHECK (amount_paid <= grand_total),
  CHECK ((status = 'draft') = (invoice_number IS NULL) OR status = 'cancelled'),
  FOREIGN KEY (client_id, workspace_id) REFERENCES clients(id, workspace_id) ON DELETE CASCADE,
  UNIQUE (id, workspace_id)
);
CREATE UNIQUE INDEX uq_invoices_number ON invoices(workspace_id, invoice_number) WHERE invoice_number IS NOT NULL;
CREATE INDEX idx_invoices_ws_date ON invoices(workspace_id, invoice_date DESC);
CREATE INDEX idx_invoices_ws_status ON invoices(workspace_id, status);
CREATE INDEX idx_invoices_client ON invoices(client_id);
CREATE TRIGGER trg_invoices_updated BEFORE UPDATE ON invoices FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE invoice_items (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id       uuid NOT NULL,
  invoice_id         uuid NOT NULL,
  position           integer NOT NULL CHECK (position >= 1),
  service_id         uuid REFERENCES client_services(id) ON DELETE SET NULL,
  service_renewal_id uuid REFERENCES service_renewals(id) ON DELETE SET NULL,   -- the billing cycle this line charges for
  description        text NOT NULL CHECK (length(description) BETWEEN 1 AND 250),
  category           text,
  reference          text,               -- domain or service reference
  period_start       date,
  period_end         date,
  renewal_date       date,
  quantity           numeric(12,2) NOT NULL DEFAULT 1 CHECK (quantity > 0),
  unit_price         numeric(14,2) NOT NULL CHECK (unit_price >= 0),
  discount           numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount >= 0),
  tax_rate           numeric(5,2) NOT NULL DEFAULT 0 CHECK (tax_rate BETWEEN 0 AND 100),
  taxable_amount     numeric(14,2) NOT NULL CHECK (taxable_amount >= 0),
  tax_amount         numeric(14,2) NOT NULL CHECK (tax_amount >= 0),
  total              numeric(14,2) NOT NULL CHECK (total >= 0),
  is_void            boolean NOT NULL DEFAULT false,   -- set when the invoice is cancelled, which frees the billing cycle
  FOREIGN KEY (invoice_id, workspace_id) REFERENCES invoices(id, workspace_id) ON DELETE CASCADE,
  UNIQUE (invoice_id, position) DEFERRABLE INITIALLY DEFERRED
);
-- THE duplicate guard: a billing cycle can be on at most one invoice that is not cancelled.
CREATE UNIQUE INDEX uq_invoice_items_one_per_cycle ON invoice_items(service_renewal_id) WHERE service_renewal_id IS NOT NULL AND NOT is_void;
CREATE INDEX idx_invoice_items_invoice ON invoice_items(invoice_id);
CREATE INDEX idx_invoice_items_service ON invoice_items(service_id);

-- --------------------------------------------------------- payments
-- Payments the client made outside this system (bank, UPI, cash ...) that staff record against an invoice.
CREATE TABLE invoice_payments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL,
  invoice_id      uuid NOT NULL,
  payment_date    date NOT NULL,
  amount          numeric(14,2) NOT NULL CHECK (amount > 0),
  currency        char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  method          text NOT NULL CHECK (method IN ('bank_transfer','upi','cash','cheque','card','other')),
  transaction_ref text,
  notes           text,
  attachment_path text,
  attachment_type text,
  recorded_by     uuid NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  seq_no          bigint NOT NULL,
  FOREIGN KEY (invoice_id, workspace_id) REFERENCES invoices(id, workspace_id) ON DELETE CASCADE
);
CREATE INDEX idx_invoice_payments_invoice ON invoice_payments(invoice_id, payment_date);

-- --------------------------------------------------------- email history
-- Every email that carried (or was meant to carry) an invoice: manual sends and renewal reminders.
CREATE TABLE invoice_email_logs (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id                uuid NOT NULL,
  invoice_id                  uuid NOT NULL,
  client_notification_log_id  uuid REFERENCES client_notification_logs(id) ON DELETE SET NULL,
  kind                        text NOT NULL CHECK (kind IN ('invoice','reminder')),
  recipient_email             citext NOT NULL,
  subject                     text NOT NULL,
  status                      text NOT NULL CHECK (status IN ('sent','failed')),
  attachment_name             text,
  attachment_sha256           text,
  error                       text,
  triggered_by                uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (invoice_id, workspace_id) REFERENCES invoices(id, workspace_id) ON DELETE CASCADE
);
CREATE INDEX idx_invoice_email_logs_invoice ON invoice_email_logs(invoice_id, created_at DESC);

-- The client email queue learns which invoice an email carries (manual invoice emails and reminders with the PDF).
ALTER TABLE client_notification_logs ADD COLUMN invoice_id uuid REFERENCES invoices(id) ON DELETE SET NULL;
CREATE INDEX idx_cnl_invoice ON client_notification_logs(invoice_id) WHERE invoice_id IS NOT NULL;

-- ------------------------------------------------- issued invoices are final
CREATE FUNCTION invoices_guard() RETURNS trigger AS $$
BEGIN
  IF OLD.status <> 'draft' AND (
       NEW.invoice_number IS DISTINCT FROM OLD.invoice_number OR NEW.invoice_type IS DISTINCT FROM OLD.invoice_type
    OR NEW.invoice_date IS DISTINCT FROM OLD.invoice_date OR NEW.due_date IS DISTINCT FROM OLD.due_date
    OR NEW.client_id IS DISTINCT FROM OLD.client_id OR NEW.currency IS DISTINCT FROM OLD.currency
    OR NEW.tax_mode IS DISTINCT FROM OLD.tax_mode OR NEW.supply_type IS DISTINCT FROM OLD.supply_type
    OR NEW.subtotal IS DISTINCT FROM OLD.subtotal OR NEW.discount_total IS DISTINCT FROM OLD.discount_total
    OR NEW.taxable_amount IS DISTINCT FROM OLD.taxable_amount OR NEW.cgst_amount IS DISTINCT FROM OLD.cgst_amount
    OR NEW.sgst_amount IS DISTINCT FROM OLD.sgst_amount OR NEW.igst_amount IS DISTINCT FROM OLD.igst_amount
    OR NEW.tax_total IS DISTINCT FROM OLD.tax_total OR NEW.grand_total IS DISTINCT FROM OLD.grand_total
    OR NEW.customer_snapshot IS DISTINCT FROM OLD.customer_snapshot OR NEW.company_snapshot IS DISTINCT FROM OLD.company_snapshot
    OR NEW.terms_conditions IS DISTINCT FROM OLD.terms_conditions OR NEW.payment_terms IS DISTINCT FROM OLD.payment_terms
    OR NEW.notes IS DISTINCT FROM OLD.notes) THEN
    RAISE EXCEPTION 'invoice % is issued and cannot be modified', OLD.id USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status <> 'draft' AND NEW.status = 'draft' THEN
    RAISE EXCEPTION 'an issued invoice cannot return to draft' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.status = 'cancelled' AND (NEW.status <> 'cancelled' OR NEW.amount_paid IS DISTINCT FROM OLD.amount_paid) THEN
    RAISE EXCEPTION 'a cancelled invoice cannot change' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_invoices_guard BEFORE UPDATE ON invoices FOR EACH ROW EXECUTE FUNCTION invoices_guard();

CREATE FUNCTION invoice_items_guard() RETURNS trigger AS $$
DECLARE
  st text;
BEGIN
  SELECT status INTO st FROM invoices WHERE id = NEW.invoice_id;
  IF st IS NOT NULL AND st <> 'draft' THEN
    -- the only changes allowed on a final invoice: voiding its lines on cancellation, and links cleared by deletions
    IF TG_OP = 'UPDATE' AND (to_jsonb(NEW) - 'is_void' - 'service_id' - 'service_renewal_id')
                          = (to_jsonb(OLD) - 'is_void' - 'service_id' - 'service_renewal_id') THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'the items of an issued invoice cannot be modified' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_invoice_items_guard BEFORE INSERT OR UPDATE ON invoice_items FOR EACH ROW EXECUTE FUNCTION invoice_items_guard();

-- ----------------------------------------------------- record numbers (ID column)
CREATE UNIQUE INDEX uq_invoices_seq ON invoices (workspace_id, seq_no);
CREATE TRIGGER trg_invoices_seq BEFORE INSERT ON invoices FOR EACH ROW EXECUTE FUNCTION assign_record_number('workspace_id');
CREATE UNIQUE INDEX uq_invoice_payments_seq ON invoice_payments (workspace_id, seq_no);
CREATE TRIGGER trg_invoice_payments_seq BEFORE INSERT ON invoice_payments FOR EACH ROW EXECUTE FUNCTION assign_record_number('workspace_id');
