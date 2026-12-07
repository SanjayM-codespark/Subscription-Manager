-- Scope 4.9.5 / 4.15.2: clients pay invoices online with the company's own Razorpay account.
CREATE TABLE client_gateway_settings (
  workspace_id       uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  enabled            boolean NOT NULL DEFAULT false,
  key_id             text,
  key_secret_enc     text,
  webhook_secret_enc text,
  updated_by         uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE client_online_orders (
  order_id            text PRIMARY KEY,
  workspace_id        uuid NOT NULL,
  client_id           uuid NOT NULL,
  invoice_id          uuid NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  amount              numeric(14,2) NOT NULL CHECK (amount > 0),
  amount_minor        bigint NOT NULL,
  currency            char(3) NOT NULL,
  status              text NOT NULL DEFAULT 'created' CHECK (status IN ('created','paid')),
  provider_payment_id text UNIQUE,
  client_payment_id   uuid REFERENCES client_payments(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  paid_at             timestamptz,
  FOREIGN KEY (client_id, workspace_id) REFERENCES clients(id, workspace_id) ON DELETE CASCADE
);

-- money paid online is recorded by no member of staff
ALTER TABLE client_payments ALTER COLUMN recorded_by DROP NOT NULL;
ALTER TABLE invoice_payments ALTER COLUMN recorded_by DROP NOT NULL;
