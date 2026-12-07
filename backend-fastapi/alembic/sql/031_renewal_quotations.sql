-- Scope 4.6.13: a quotation for the next term, sent ahead of renewal for the client to approve. It is not an invoice.
CREATE TABLE renewal_quotations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL,
  subscription_id uuid NOT NULL,
  client_id       uuid NOT NULL,
  unit_price      numeric(14,2) NOT NULL CHECK (unit_price >= 0),
  term_months     integer NOT NULL CHECK (term_months BETWEEN 1 AND 600),
  total_per_bill  numeric(14,2) NOT NULL,
  term_total      numeric(14,2) NOT NULL,
  currency        char(3) NOT NULL,
  valid_until     date NOT NULL,
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open','approved','declined')),
  doc             jsonb NOT NULL,   -- what the PDF prints, as it was when quoted
  created_by      uuid NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  decided_by      uuid REFERENCES users(id),
  decided_at      timestamptz,
  seq_no          bigint NOT NULL,
  FOREIGN KEY (subscription_id, workspace_id) REFERENCES client_subscriptions(id, workspace_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_renewal_quotations_seq ON renewal_quotations (workspace_id, seq_no);
CREATE INDEX idx_renewal_quotations_sub ON renewal_quotations (subscription_id);
CREATE TRIGGER trg_renewal_quotations_seq BEFORE INSERT ON renewal_quotations FOR EACH ROW EXECUTE FUNCTION assign_record_number('workspace_id');
