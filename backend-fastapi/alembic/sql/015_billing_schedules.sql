-- 015_billing_schedules: one row per billing cycle of a client subscription (scope 4.8.1).
-- Rows are 'scheduled' until invoicing (a later step) bills them; cancelling a subscription voids the future ones.

CREATE TABLE billing_schedules (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL,
  subscription_id uuid NOT NULL,
  period_no       integer NOT NULL CHECK (period_no >= 1),
  period_start    date NOT NULL,
  period_end      date,                          -- NULL only for one-time billing without an expiry
  invoice_date    date NOT NULL,
  due_date        date NOT NULL,
  amount          numeric(14,2) NOT NULL CHECK (amount >= 0),      -- including tax
  tax_amount      numeric(14,2) NOT NULL CHECK (tax_amount >= 0),
  currency        char(3) NOT NULL,
  status          text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','invoiced','paid','void')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (period_end IS NULL OR period_end >= period_start),
  UNIQUE (subscription_id, period_no),
  FOREIGN KEY (subscription_id, workspace_id) REFERENCES client_subscriptions(id, workspace_id) ON DELETE CASCADE
);
CREATE INDEX idx_billing_schedules_due ON billing_schedules(workspace_id, due_date) WHERE status <> 'void';
CREATE TRIGGER trg_billing_schedules_updated BEFORE UPDATE ON billing_schedules FOR EACH ROW EXECUTE FUNCTION set_updated_at();
