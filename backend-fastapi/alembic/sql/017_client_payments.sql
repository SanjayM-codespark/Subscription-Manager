-- 017_client_payments: money received from a client (scope 4.9.1 to 4.9.3).
-- A client payment has a receipt number and is applied to one or more invoices: each application is an
-- invoice_payments row. Whatever is not applied is the client's credit. Payments recorded before this
-- migration keep client_payment_id NULL and have no receipt.

CREATE TABLE client_payments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id       uuid NOT NULL,
  receipt_number  text NOT NULL,
  payment_date    date NOT NULL,
  amount          numeric(14,2) NOT NULL CHECK (amount > 0),
  currency        char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  method          text NOT NULL CHECK (method IN ('bank_transfer','duitnow','fpx','upi','cash','cheque','card','other')),
  transaction_ref text,
  notes           text,
  attachment_path text,
  attachment_type text,
  receipt         jsonb NOT NULL,   -- what the receipt prints, as it was when the money was recorded
  recorded_by     uuid NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  seq_no          bigint NOT NULL,
  FOREIGN KEY (client_id, workspace_id) REFERENCES clients(id, workspace_id) ON DELETE CASCADE,
  UNIQUE (id, workspace_id)
);
CREATE UNIQUE INDEX uq_client_payments_receipt ON client_payments(workspace_id, receipt_number);
CREATE INDEX idx_client_payments_client ON client_payments(client_id, payment_date);
CREATE UNIQUE INDEX uq_client_payments_seq ON client_payments (workspace_id, seq_no);
CREATE TRIGGER trg_client_payments_seq BEFORE INSERT ON client_payments FOR EACH ROW EXECUTE FUNCTION assign_record_number('workspace_id');

ALTER TABLE invoice_payments ADD COLUMN client_payment_id uuid REFERENCES client_payments(id) ON DELETE CASCADE;
CREATE INDEX idx_invoice_payments_client_payment ON invoice_payments(client_payment_id) WHERE client_payment_id IS NOT NULL;

ALTER TABLE invoice_payments DROP CONSTRAINT invoice_payments_method_check;
ALTER TABLE invoice_payments ADD CONSTRAINT invoice_payments_method_check
  CHECK (method IN ('bank_transfer','duitnow','fpx','upi','cash','cheque','card','other'));

-- the email queue learns which payment a receipt email carries
ALTER TABLE client_notification_logs ADD COLUMN client_payment_id uuid REFERENCES client_payments(id) ON DELETE CASCADE;
