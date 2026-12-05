-- 013_service_catalogue: services are defined once per company and reused by subscriptions (scope 4.5).
-- Additive only: client_services and its history are not touched.

CREATE TABLE services (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id      uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name              text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  code              text NOT NULL CHECK (code ~ '^[A-Z0-9_-]{1,30}$'),
  category_id       uuid REFERENCES service_categories(id),
  description       text,
  default_price     numeric(14,2) NOT NULL CHECK (default_price >= 0),
  currency          char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  tax_applicable    boolean NOT NULL DEFAULT false,
  billing_cycle     text NOT NULL CHECK (billing_cycle IN ('monthly','quarterly','half_yearly','yearly','one_time','custom')),
  cycle_months      integer CHECK (cycle_months BETWEEN 1 AND 600),
  term_months       integer CHECK (term_months BETWEEN 1 AND 600),   -- NULL = open ended
  billing_mode      text NOT NULL DEFAULT 'advance' CHECK (billing_mode IN ('advance','arrears')),
  invoice_lead_days integer NOT NULL DEFAULT 7 CHECK (invoice_lead_days BETWEEN 0 AND 365),
  payment_terms_days integer NOT NULL DEFAULT 7 CHECK (payment_terms_days BETWEEN 0 AND 365),
  grace_days        integer NOT NULL DEFAULT 0 CHECK (grace_days BETWEEN 0 AND 365),
  is_active         boolean NOT NULL DEFAULT true,
  created_by        uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  seq_no            bigint NOT NULL,
  CHECK ((billing_cycle = 'custom') = (cycle_months IS NOT NULL)),
  UNIQUE (id, workspace_id)
);
CREATE UNIQUE INDEX uq_services_ws_name ON services(workspace_id, lower(name));
CREATE UNIQUE INDEX uq_services_ws_code ON services(workspace_id, code);
CREATE UNIQUE INDEX uq_services_seq ON services(workspace_id, seq_no);
CREATE TRIGGER trg_services_updated BEFORE UPDATE ON services FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_services_seq BEFORE INSERT ON services FOR EACH ROW EXECUTE FUNCTION assign_record_number('workspace_id');

-- extra detail fields a subscription of this service asks for (unit no., serial no. ...)
CREATE TABLE service_fields (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  service_id   uuid NOT NULL,
  label        text NOT NULL CHECK (length(label) BETWEEN 1 AND 100),
  field_type   text NOT NULL CHECK (field_type IN ('text','number','date','checkbox','dropdown')),
  options      text[] NOT NULL DEFAULT '{}',
  required     boolean NOT NULL DEFAULT false,
  position     integer NOT NULL,
  FOREIGN KEY (service_id, workspace_id) REFERENCES services(id, workspace_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_service_fields_label ON service_fields(service_id, lower(label));

CREATE TABLE service_documents (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  service_id   uuid NOT NULL,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 150),
  position     integer NOT NULL,
  FOREIGN KEY (service_id, workspace_id) REFERENCES services(id, workspace_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_service_documents_name ON service_documents(service_id, lower(name));
