-- 019_client_documents: documents and agreements of clients and their subscriptions (scope 4.7.1 to 4.7.6, 4.5.8).

CREATE TABLE client_documents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id       uuid NOT NULL,
  subscription_id uuid REFERENCES client_subscriptions(id) ON DELETE SET NULL,   -- NULL = a document of the client
  doc_type        text NOT NULL CHECK (doc_type IN ('agreement','quotation','po','certificate','id_copy','report','other')),
  title           text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  checklist_name  text,              -- which of the service's required documents this is
  issue_date      date,
  expiry_date     date,
  notes           text,
  current_version integer NOT NULL DEFAULT 1,
  deleted_at      timestamptz,       -- soft delete: the files are kept
  deleted_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  seq_no          bigint NOT NULL,
  FOREIGN KEY (client_id, workspace_id) REFERENCES clients(id, workspace_id) ON DELETE CASCADE
);
CREATE INDEX idx_client_documents_client ON client_documents(client_id) WHERE deleted_at IS NULL;
CREATE INDEX idx_client_documents_subscription ON client_documents(subscription_id) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX uq_client_documents_seq ON client_documents (workspace_id, seq_no);
CREATE TRIGGER trg_client_documents_seq BEFORE INSERT ON client_documents FOR EACH ROW EXECUTE FUNCTION assign_record_number('workspace_id');
CREATE TRIGGER trg_client_documents_updated BEFORE UPDATE ON client_documents FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- every file ever uploaded for a document; replacing adds a row
CREATE TABLE client_document_versions (
  document_id uuid NOT NULL REFERENCES client_documents(id) ON DELETE CASCADE,
  version     integer NOT NULL,
  file_name   text NOT NULL,
  file_type   text NOT NULL,
  size_bytes  bigint NOT NULL,
  file_path   text NOT NULL,
  uploaded_by uuid REFERENCES users(id) ON DELETE SET NULL,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (document_id, version)
);

-- documents emailed to a client, and document expiry reminders
ALTER TABLE client_notification_logs ADD COLUMN document_id uuid REFERENCES client_documents(id) ON DELETE CASCADE;
ALTER TABLE client_notification_logs ADD COLUMN document_ids jsonb;

ALTER TABLE subscription_reminder_rules DROP CONSTRAINT subscription_reminder_rules_rule_type_check;
ALTER TABLE subscription_reminder_rules ADD CONSTRAINT subscription_reminder_rules_rule_type_check
  CHECK (rule_type IN ('renewal','payment','document'));
