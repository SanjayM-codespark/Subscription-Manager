-- 009_client_renewals: client-based renewal management for company workspaces.
-- Our company sells services (domains, SSL, hosting ...) to its own customers ("clients") and tracks their renewals.
-- Everything here is additive: personal workspaces and the existing renewals/payments/categories tables are untouched.
-- Every table carries workspace_id and uses composite foreign keys, so a row can never point at another tenant's record.

-- ---------------------------------------------------------------- clients
CREATE TABLE clients (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  company_name    text NOT NULL CHECK (length(company_name) BETWEEN 1 AND 200),
  logo_url        text,
  contact_person  text NOT NULL CHECK (length(contact_person) BETWEEN 1 AND 200),
  primary_email   varchar(255) NOT NULL,
  secondary_email varchar(255),
  phone           text NOT NULL,
  alt_phone       text,
  address         text,
  city            text,
  state           text,
  country         text,
  gst_number      text,
  website_url     text,
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
  notes           text,
  created_by      uuid NOT NULL REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  seq_no          bigint NOT NULL,
  UNIQUE (id, workspace_id)
);
-- the same client is never entered twice in one workspace
CREATE UNIQUE INDEX uq_clients_ws_name ON clients(workspace_id, lower(company_name));
CREATE INDEX idx_clients_ws_status ON clients(workspace_id, status);
CREATE TRIGGER trg_clients_updated BEFORE UPDATE ON clients FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Extra people at the client. Their emails can receive renewal reminders. This table is also the identity a future
-- client portal login would hang off (a nullable user link can be added without touching anything else).
CREATE TABLE client_contacts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL,
  client_id     uuid NOT NULL,
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  email         varchar(255) NOT NULL,
  phone         text,
  job_title     text,
  receives_renewal_emails boolean NOT NULL DEFAULT true,
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (client_id, workspace_id) REFERENCES clients(id, workspace_id) ON DELETE CASCADE,
  UNIQUE (id, client_id, workspace_id),
  UNIQUE (client_id, email)
);
CREATE TRIGGER trg_client_contacts_updated BEFORE UPDATE ON client_contacts FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Client-level consent for our reminder emails. No row means the default (email on).
-- push_enabled is stored for the future client portal; nothing sends client push today.
CREATE TABLE client_notification_preferences (
  client_id     uuid PRIMARY KEY,
  workspace_id  uuid NOT NULL,
  email_enabled boolean NOT NULL DEFAULT true,
  push_enabled  boolean NOT NULL DEFAULT false,
  consent_note  text,
  updated_by    uuid REFERENCES users(id),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (client_id, workspace_id) REFERENCES clients(id, workspace_id) ON DELETE CASCADE
);

-- ------------------------------------------------------- service categories
-- workspace_id NULL = default category offered to every workspace; workspaces add their own.
CREATE TABLE service_categories (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid REFERENCES workspaces(id) ON DELETE CASCADE,
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  seq_no        bigint NOT NULL
);
CREATE UNIQUE INDEX uq_svc_cat_ws_name ON service_categories(workspace_id, lower(name)) WHERE workspace_id IS NOT NULL;
CREATE UNIQUE INDEX uq_svc_cat_system_name ON service_categories(lower(name)) WHERE workspace_id IS NULL;
CREATE TRIGGER trg_svc_cat_updated BEFORE UPDATE ON service_categories FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- -------------------------------------------------------------- services
CREATE TABLE client_services (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id        uuid NOT NULL,
  client_id           uuid NOT NULL,
  name                text NOT NULL CHECK (length(name) BETWEEN 1 AND 250),
  category_id         uuid REFERENCES service_categories(id),
  description         text,
  provider            text,
  domain_name         text,
  reference_enc       text,            -- account / service reference, encrypted at rest (never returned in lists)
  purchase_date       date,
  start_date          date NOT NULL,
  current_expiry_date date NOT NULL,   -- always equals the current term's end date
  renewal_period      text NOT NULL CHECK (renewal_period IN ('monthly','quarterly','half_yearly','yearly','custom')),
  custom_interval_months integer CHECK (custom_interval_months BETWEEN 1 AND 600),
  renewal_amount      numeric(14,2) NOT NULL CHECK (renewal_amount >= 0),
  currency            char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  tax_amount          numeric(14,2) NOT NULL DEFAULT 0 CHECK (tax_amount >= 0),
  total_amount        numeric(14,2) GENERATED ALWAYS AS (renewal_amount + tax_amount) STORED,
  responsible_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  client_contact_id   uuid,
  client_notification_emails   text[] NOT NULL DEFAULT '{}',   -- stored lower-case
  internal_notification_emails text[] NOT NULL DEFAULT '{}',
  auto_renewal        boolean NOT NULL DEFAULT false,   -- informational: nothing renews by itself, staff record each renewal
  status              text NOT NULL DEFAULT 'active' CHECK (status IN ('active','renewal_pending','cancelled')),
  notes               text,
  created_by          uuid NOT NULL REFERENCES users(id),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  seq_no              bigint NOT NULL,
  CHECK (current_expiry_date >= start_date),
  CHECK ((renewal_period = 'custom') = (custom_interval_months IS NOT NULL)),
  FOREIGN KEY (client_id, workspace_id) REFERENCES clients(id, workspace_id) ON DELETE CASCADE,
  FOREIGN KEY (client_contact_id, client_id, workspace_id) REFERENCES client_contacts(id, client_id, workspace_id),
  UNIQUE (id, workspace_id),
  UNIQUE (id, client_id, workspace_id)
);
-- the same service (same name and domain) cannot be added twice for one client while it is still in use
CREATE UNIQUE INDEX uq_client_service_dup ON client_services(client_id, lower(name), lower(COALESCE(domain_name, '')))
  WHERE status <> 'cancelled';
CREATE INDEX idx_client_services_ws_expiry ON client_services(workspace_id, current_expiry_date) WHERE status <> 'cancelled';
CREATE INDEX idx_client_services_client ON client_services(client_id);
CREATE INDEX idx_client_services_resp ON client_services(responsible_user_id);
CREATE TRIGGER trg_client_services_updated BEFORE UPDATE ON client_services FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ------------------------------------------------------ renewal history
-- One row per term of a service. Renewing closes the current row and adds the next one; rows are never overwritten.
CREATE TABLE service_renewals (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL,
  client_id     uuid NOT NULL,
  service_id    uuid NOT NULL,
  term_no       integer NOT NULL CHECK (term_no >= 1),
  period_start  date NOT NULL,
  period_end    date NOT NULL,
  amount        numeric(14,2) NOT NULL CHECK (amount >= 0),
  tax_amount    numeric(14,2) NOT NULL DEFAULT 0 CHECK (tax_amount >= 0),
  total_amount  numeric(14,2) GENERATED ALWAYS AS (amount + tax_amount) STORED,
  currency      char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status        text NOT NULL DEFAULT 'current' CHECK (status IN ('current','renewed','cancelled')),
  renewed_at    timestamptz,           -- when this term was superseded by the next one
  created_by    uuid NOT NULL REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  seq_no        bigint NOT NULL,
  CHECK (period_end >= period_start),
  FOREIGN KEY (service_id, client_id, workspace_id) REFERENCES client_services(id, client_id, workspace_id) ON DELETE CASCADE,
  UNIQUE (id, workspace_id),
  UNIQUE (id, service_id, client_id, workspace_id),
  UNIQUE (service_id, term_no)
);
CREATE UNIQUE INDEX uq_service_one_current ON service_renewals(service_id) WHERE status = 'current';
CREATE INDEX idx_service_renewals_ws_end ON service_renewals(workspace_id, period_end) WHERE status = 'current';
CREATE INDEX idx_service_renewals_client ON service_renewals(client_id);

-- --------------------------------------------------------------- payments
-- Payments made outside this system (bank, UPI, cash ...) that staff record. No gateway is involved.
CREATE TABLE renewal_payments (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id       uuid NOT NULL,
  client_id          uuid NOT NULL,
  service_id         uuid NOT NULL,
  service_renewal_id uuid NOT NULL,
  payment_date       date NOT NULL,
  amount             numeric(14,2) NOT NULL CHECK (amount >= 0),
  currency           char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  method             text NOT NULL CHECK (method IN ('bank_transfer','upi','cash','cheque','other')),
  transaction_ref    text,
  invoice_number     text,
  status             text NOT NULL DEFAULT 'paid' CHECK (status IN ('pending','paid','partially_paid','failed','refunded')),
  notes              text,
  recorded_by        uuid NOT NULL REFERENCES users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  seq_no             bigint NOT NULL,
  FOREIGN KEY (service_renewal_id, service_id, client_id, workspace_id)
    REFERENCES service_renewals(id, service_id, client_id, workspace_id) ON DELETE CASCADE
);
CREATE INDEX idx_renewal_payments_ws_date ON renewal_payments(workspace_id, payment_date DESC);
CREATE INDEX idx_renewal_payments_term ON renewal_payments(service_renewal_id);
CREATE INDEX idx_renewal_payments_client ON renewal_payments(client_id);
CREATE TRIGGER trg_renewal_payments_updated BEFORE UPDATE ON renewal_payments FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ------------------------------------------------------------ audit trail
CREATE TABLE renewal_activity_logs (
  id                 bigserial PRIMARY KEY,
  workspace_id       uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id          uuid,
  service_id         uuid,
  service_renewal_id uuid,
  actor_user_id      uuid REFERENCES users(id) ON DELETE SET NULL,
  action             text NOT NULL,
  details            jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_activity_client ON renewal_activity_logs(client_id, created_at DESC);
CREATE INDEX idx_activity_service ON renewal_activity_logs(service_id, created_at DESC);
CREATE INDEX idx_activity_ws ON renewal_activity_logs(workspace_id, created_at DESC);

-- ------------------------------------------------------ reminder settings
-- Offsets are days before the expiry date: 30 = thirty days before, 0 = on the day, -1 = one day after (overdue).
-- No row means the defaults below (kept in code as well).
CREATE TABLE client_settings (
  workspace_id          uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  client_reminder_days   integer[] NOT NULL DEFAULT '{30,15,7,3,1,0,-1}',
  internal_reminder_days integer[] NOT NULL DEFAULT '{30,15,7,3,1,0,-1}',
  internal_emails        text[]    NOT NULL DEFAULT '{}',
  notify_clients         boolean   NOT NULL DEFAULT true,
  notify_internal        boolean   NOT NULL DEFAULT true,
  expiring_soon_days     integer   NOT NULL DEFAULT 30 CHECK (expiring_soon_days BETWEEN 1 AND 365),
  sender_name            text,
  email_signature        text,
  updated_by             uuid REFERENCES users(id),
  updated_at             timestamptz NOT NULL DEFAULT now()
);

-- ------------------------------------------------- notification log + queue
-- Every reminder email about a client service (to the client AND to our team) is one row here: the queue the worker
-- drains and the permanent history. dedupe_key makes scheduling idempotent: one row per term, interval and recipient.
CREATE TABLE client_notification_logs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id       uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  client_id          uuid NOT NULL,
  service_id         uuid,
  service_renewal_id uuid,
  audience           text NOT NULL CHECK (audience IN ('client','internal')),
  channel            text NOT NULL DEFAULT 'email' CHECK (channel IN ('email')),
  template           text NOT NULL,
  days_before        integer,
  recipient_email    varchar(255) NOT NULL,
  recipient_user_id  uuid REFERENCES users(id) ON DELETE SET NULL,
  subject            text NOT NULL,
  body_text          text NOT NULL,
  dedupe_key         text NOT NULL UNIQUE,
  origin             text NOT NULL DEFAULT 'schedule' CHECK (origin IN ('schedule','manual')),
  triggered_by       uuid REFERENCES users(id) ON DELETE SET NULL,
  status             text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','sent','failed','cancelled','skipped')),
  scheduled_for      timestamptz NOT NULL DEFAULT now(),
  attempts           integer NOT NULL DEFAULT 0,
  next_attempt_at    timestamptz NOT NULL DEFAULT now(),
  locked_at          timestamptz,
  provider_response  jsonb,
  last_error         text,
  sent_at            timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  seq_no             bigint NOT NULL,
  FOREIGN KEY (client_id, workspace_id) REFERENCES clients(id, workspace_id) ON DELETE CASCADE,
  FOREIGN KEY (service_renewal_id, workspace_id) REFERENCES service_renewals(id, workspace_id) ON DELETE CASCADE
);
CREATE INDEX idx_cnl_queue ON client_notification_logs(next_attempt_at) WHERE status = 'pending';
CREATE INDEX idx_cnl_processing ON client_notification_logs(locked_at) WHERE status = 'processing';
CREATE INDEX idx_cnl_ws ON client_notification_logs(workspace_id, created_at DESC);
CREATE INDEX idx_cnl_client ON client_notification_logs(client_id, created_at DESC);
CREATE INDEX idx_cnl_term ON client_notification_logs(service_renewal_id) WHERE status = 'pending';

-- Our own team's in-app and browser alerts for client renewals reuse the existing per-user notification pipeline
-- (preferences, devices, bell, retries). They just need to point at the client renewal instead of a personal one.
ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check CHECK (kind IN ('reminder','completion','test','client_reminder'));
ALTER TABLE notifications ADD COLUMN service_renewal_id uuid REFERENCES service_renewals(id) ON DELETE CASCADE;
CREATE INDEX idx_notif_service_renewal ON notifications(service_renewal_id) WHERE service_renewal_id IS NOT NULL;

-- ----------------------------------------------------- record numbers (ID column)
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['clients','service_categories','client_services','service_renewals','renewal_payments','client_notification_logs']
  LOOP
    EXECUTE format('CREATE UNIQUE INDEX %I ON %I (workspace_id, seq_no)', 'uq_' || t || '_seq', t);
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION assign_record_number(%L)',
      'trg_' || t || '_seq', t, 'workspace_id');
  END LOOP;
END $$;

-- default categories every workspace can use (administrators add, rename or switch off their own on top)
INSERT INTO service_categories(workspace_id, name) VALUES
  (NULL, 'Domain Registration'), (NULL, 'SSL Certificate'), (NULL, 'Website Hosting'), (NULL, 'Cloud Hosting'),
  (NULL, 'Business Email'), (NULL, 'Software License'), (NULL, 'Software Maintenance'), (NULL, 'Server Maintenance'),
  (NULL, 'Website Maintenance'), (NULL, 'Mobile Application Maintenance'), (NULL, 'API Services'), (NULL, 'Other Services');