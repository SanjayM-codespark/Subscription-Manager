-- 014_client_subscriptions: a client taking a catalogue service for a term (scope 4.6).
-- Named client_subscriptions because "subscriptions" already holds this product's own paid plans.
-- Billing terms and detail fields are copied from the service, so later catalogue edits do not change agreed contracts.

CREATE TABLE client_subscriptions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id       uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id          uuid NOT NULL,
  service_id         uuid NOT NULL,
  status             text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','cancelled')),
  details            jsonb NOT NULL DEFAULT '{"fields": [], "values": {}}'::jsonb,
  quantity           numeric(10,2) NOT NULL CHECK (quantity > 0),
  unit_price         numeric(14,2) NOT NULL CHECK (unit_price >= 0),
  discount_type      text NOT NULL DEFAULT 'amount' CHECK (discount_type IN ('amount','percent')),
  discount_value     numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_value >= 0),
  tax_rate           numeric(5,2) NOT NULL DEFAULT 0 CHECK (tax_rate >= 0 AND tax_rate < 100),
  discount_amount    numeric(14,2) NOT NULL,
  tax_amount         numeric(14,2) NOT NULL,
  total_amount       numeric(14,2) NOT NULL CHECK (total_amount >= 0),   -- per billing cycle
  currency           char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  start_date         date NOT NULL,
  term_months        integer CHECK (term_months BETWEEN 1 AND 600),      -- NULL = open ended
  expiry_date        date,
  expiry_reason      text,                                               -- set when the expiry was changed by hand
  billing_cycle      text NOT NULL CHECK (billing_cycle IN ('monthly','quarterly','half_yearly','yearly','one_time','custom')),
  cycle_months       integer CHECK (cycle_months BETWEEN 1 AND 600),
  billing_mode       text NOT NULL CHECK (billing_mode IN ('advance','arrears')),
  invoice_lead_days  integer NOT NULL,
  payment_terms_days integer NOT NULL,
  grace_days         integer NOT NULL,
  first_invoice_date date NOT NULL,
  auto_renew         boolean NOT NULL DEFAULT false,
  assigned_user_id   uuid REFERENCES users(id) ON DELETE SET NULL,
  notes              text,
  cancel_reason      text,
  cancel_date        date,
  activated_at       timestamptz,
  created_by         uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  seq_no             bigint NOT NULL,
  CHECK (expiry_date IS NULL OR expiry_date >= start_date),
  CHECK ((billing_cycle = 'custom') = (cycle_months IS NOT NULL)),
  FOREIGN KEY (client_id, workspace_id) REFERENCES clients(id, workspace_id) ON DELETE CASCADE,
  FOREIGN KEY (service_id, workspace_id) REFERENCES services(id, workspace_id),
  UNIQUE (id, workspace_id)
);
CREATE INDEX idx_client_subs_ws_expiry ON client_subscriptions(workspace_id, expiry_date);
CREATE INDEX idx_client_subs_client ON client_subscriptions(client_id);
CREATE UNIQUE INDEX uq_client_subs_seq ON client_subscriptions(workspace_id, seq_no);
CREATE TRIGGER trg_client_subs_updated BEFORE UPDATE ON client_subscriptions FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_client_subs_seq BEFORE INSERT ON client_subscriptions FOR EACH ROW EXECUTE FUNCTION assign_record_number('workspace_id');
