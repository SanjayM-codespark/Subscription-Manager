-- Scope 4.8.8: deposits are held for the client, not earned, so they live apart from payments and revenue.
CREATE TABLE client_deposits (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id       uuid NOT NULL,
  subscription_id uuid REFERENCES client_subscriptions(id) ON DELETE SET NULL,
  received_on     date NOT NULL,
  amount          numeric(14,2) NOT NULL CHECK (amount > 0),
  currency        char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  method          text NOT NULL CHECK (method IN ('bank_transfer','duitnow','fpx','upi','cash','cheque','card','other')),
  reference       text,
  notes           text,
  recorded_by     uuid NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  seq_no          bigint NOT NULL,
  FOREIGN KEY (client_id, workspace_id) REFERENCES clients(id, workspace_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_client_deposits_seq ON client_deposits (workspace_id, seq_no);
CREATE INDEX idx_client_deposits_client ON client_deposits(client_id);
CREATE TRIGGER trg_client_deposits_seq BEFORE INSERT ON client_deposits FOR EACH ROW EXECUTE FUNCTION assign_record_number('workspace_id');

-- money given back, or kept for damage or unpaid charges
CREATE TABLE client_deposit_movements (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deposit_id  uuid NOT NULL REFERENCES client_deposits(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('refund','deduction')),
  amount      numeric(14,2) NOT NULL CHECK (amount > 0),
  moved_on    date NOT NULL,
  reason      text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  recorded_by uuid NOT NULL REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_deposit_movements ON client_deposit_movements(deposit_id);

-- the period of an emailed statement
ALTER TABLE client_notification_logs ADD COLUMN details jsonb;
