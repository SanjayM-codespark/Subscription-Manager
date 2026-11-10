-- 001_init: core schema for the Renewal Management System
-- CREATE EXTENSION IF NOT EXISTS pgcrypto;
-- CREATE EXTENSION IF NOT EXISTS citext;

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END;
$$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------- users
CREATE TABLE users (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email             citext NOT NULL UNIQUE,
  password_hash     text NOT NULL,
  full_name         text NOT NULL CHECK (length(full_name) BETWEEN 1 AND 200),
  phone             text,
  email_verified_at timestamptz,
  is_platform_admin boolean NOT NULL DEFAULT false,
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active','deactivated','suspended')),
  failed_logins     integer NOT NULL DEFAULT 0,
  locked_until      timestamptz,
  last_login_at     timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER trg_users_updated BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- server-side sessions (token itself is never stored, only its SHA-256)
CREATE TABLE sessions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,
  csrf_token  text NOT NULL,
  user_agent  text,
  ip          text,
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_sessions_user ON sessions(user_id);

CREATE TABLE password_reset_tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_prt_user ON password_reset_tokens(user_id);

CREATE TABLE email_verification_tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ----------------------------------------------------------- workspaces
CREATE TABLE workspaces (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  type             text NOT NULL CHECK (type IN ('personal','company')),
  timezone         text NOT NULL DEFAULT 'UTC',
  default_currency char(3) NOT NULL DEFAULT 'USD' CHECK (default_currency ~ '^[A-Z]{3}$'),
  profile          jsonb NOT NULL DEFAULT '{}'::jsonb,
  status           text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','archived')),
  created_by       uuid NOT NULL REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER trg_ws_updated BEFORE UPDATE ON workspaces FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE workspace_members (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role          text NOT NULL CHECK (role IN ('owner','admin','manager','member')),
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active','removed')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, user_id)
);
CREATE INDEX idx_wm_user ON workspace_members(user_id) WHERE status = 'active';
-- exactly one active owner per workspace
CREATE UNIQUE INDEX uq_wm_one_owner ON workspace_members(workspace_id) WHERE role = 'owner' AND status = 'active';
CREATE TRIGGER trg_wm_updated BEFORE UPDATE ON workspace_members FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE workspace_invitations (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  email         citext NOT NULL,
  role          text NOT NULL CHECK (role IN ('admin','manager','member')),
  token_hash    text NOT NULL UNIQUE,
  invited_by    uuid NOT NULL REFERENCES users(id),
  expires_at    timestamptz NOT NULL,
  accepted_at   timestamptz,
  revoked_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_invite_pending ON workspace_invitations(workspace_id, email)
  WHERE accepted_at IS NULL AND revoked_at IS NULL;

-- ----------------------------------------------------------- categories
-- workspace_id NULL = system default category shared by every workspace
CREATE TABLE categories (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid REFERENCES workspaces(id) ON DELETE CASCADE,
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  color         text,
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_cat_ws_name ON categories(workspace_id, lower(name)) WHERE workspace_id IS NOT NULL;
CREATE UNIQUE INDEX uq_cat_system_name ON categories(lower(name)) WHERE workspace_id IS NULL;
CREATE TRIGGER trg_cat_updated BEFORE UPDATE ON categories FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ------------------------------------------------------------- renewals
CREATE TABLE renewals (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id       uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  category_id        uuid REFERENCES categories(id),
  name               text NOT NULL CHECK (length(name) BETWEEN 1 AND 250),
  vendor             text,
  description        text,
  reference_number   text,
  start_date         date NOT NULL,
  expiry_date        date NOT NULL,
  frequency          text NOT NULL CHECK (frequency IN ('one_time','monthly','quarterly','semi_annual','yearly','custom')),
  custom_interval_months integer CHECK (custom_interval_months BETWEEN 1 AND 600),
  expected_cost      numeric(14,2) NOT NULL DEFAULT 0 CHECK (expected_cost >= 0),
  currency           char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  auto_renew         boolean NOT NULL DEFAULT false,
  assigned_user_id   uuid REFERENCES users(id) ON DELETE SET NULL,
  owner_user_id      uuid REFERENCES users(id) ON DELETE SET NULL,
  contact_name       text,
  contact_email      text,
  contact_phone      text,
  notes              text,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled','archived')),
  created_by         uuid NOT NULL REFERENCES users(id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (expiry_date >= start_date),
  CHECK ((frequency = 'custom') = (custom_interval_months IS NOT NULL)),
  UNIQUE (id, workspace_id)
);
CREATE INDEX idx_renewals_ws_expiry ON renewals(workspace_id, expiry_date) WHERE status = 'active';
CREATE INDEX idx_renewals_ws_status ON renewals(workspace_id, status);
CREATE INDEX idx_renewals_assigned ON renewals(assigned_user_id);
CREATE TRIGGER trg_renewals_updated BEFORE UPDATE ON renewals FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- a category must be a system category or belong to the renewal's workspace
CREATE FUNCTION check_renewal_category() RETURNS trigger AS $$
DECLARE cat_ws uuid; found boolean;
BEGIN
  IF NEW.category_id IS NULL THEN RETURN NEW; END IF;
  SELECT true, workspace_id INTO found, cat_ws FROM categories WHERE id = NEW.category_id;
  IF NOT found THEN RAISE EXCEPTION 'category not found'; END IF;
  IF cat_ws IS NOT NULL AND cat_ws <> NEW.workspace_id THEN
    RAISE EXCEPTION 'category belongs to another workspace' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_renewal_category BEFORE INSERT OR UPDATE OF category_id, workspace_id ON renewals
  FOR EACH ROW EXECUTE FUNCTION check_renewal_category();

CREATE TABLE renewal_periods (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  renewal_id    uuid NOT NULL,
  workspace_id  uuid NOT NULL,
  period_start  date NOT NULL,
  period_end    date NOT NULL,
  cost          numeric(14,2) NOT NULL DEFAULT 0 CHECK (cost >= 0),
  currency      char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status        text NOT NULL DEFAULT 'current' CHECK (status IN ('current','completed','lapsed','cancelled')),
  completed_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK (period_end >= period_start),
  CHECK ((status = 'completed') = (completed_at IS NOT NULL)),
  FOREIGN KEY (renewal_id, workspace_id) REFERENCES renewals(id, workspace_id) ON DELETE CASCADE,
  UNIQUE (id, workspace_id)
);
CREATE UNIQUE INDEX uq_period_one_current ON renewal_periods(renewal_id) WHERE status = 'current';
CREATE UNIQUE INDEX uq_period_range ON renewal_periods(renewal_id, period_start, period_end);
CREATE INDEX idx_periods_ws ON renewal_periods(workspace_id, period_end);

-- ------------------------------------------------------------- payments
CREATE TABLE payments (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id      uuid NOT NULL,
  renewal_id        uuid NOT NULL,
  renewal_period_id uuid NOT NULL,
  amount            numeric(14,2) NOT NULL CHECK (amount >= 0),
  currency          char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  payment_date      date NOT NULL,
  method            text NOT NULL CHECK (method IN ('bank_transfer','card','cash','upi','other')),
  transaction_ref   text,
  receipt_path      text,
  notes             text,
  status            text NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed','voided')),
  corrects_payment_id uuid REFERENCES payments(id),
  recorded_by       uuid NOT NULL REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (renewal_period_id, workspace_id) REFERENCES renewal_periods(id, workspace_id),
  FOREIGN KEY (renewal_id, workspace_id) REFERENCES renewals(id, workspace_id)
);
CREATE INDEX idx_payments_ws_date ON payments(workspace_id, payment_date DESC);
CREATE INDEX idx_payments_period ON payments(renewal_period_id);

-- ------------------------------------------------------------ reminders
-- workspace_id NULL = system default rule set
CREATE TABLE reminder_rules (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid REFERENCES workspaces(id) ON DELETE CASCADE,
  days_before   integer NOT NULL CHECK (days_before BETWEEN 0 AND 365),
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_rr_ws_days ON reminder_rules(workspace_id, days_before) WHERE workspace_id IS NOT NULL;
CREATE UNIQUE INDEX uq_rr_sys_days ON reminder_rules(days_before) WHERE workspace_id IS NULL;

CREATE TABLE notification_preferences (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  email_enabled boolean NOT NULL DEFAULT true,
  push_enabled  boolean NOT NULL DEFAULT true,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, workspace_id)
);

CREATE TABLE devices (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform    text NOT NULL CHECK (platform IN ('android','ios','web')),
  token       text NOT NULL UNIQUE,
  is_active   boolean NOT NULL DEFAULT true,
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_devices_user ON devices(user_id) WHERE is_active;

-- notifications double as the durable job queue; dedupe_key makes scheduling idempotent
CREATE TABLE notifications (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  renewal_id     uuid,
  renewal_period_id uuid,
  kind           text NOT NULL CHECK (kind IN ('reminder','completion','test')),
  channel        text NOT NULL CHECK (channel IN ('email','push','in_app')),
  title          text NOT NULL,
  body           text NOT NULL,
  link           text,
  dedupe_key     text NOT NULL UNIQUE,
  scheduled_for  timestamptz NOT NULL DEFAULT now(),
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','sent','failed','cancelled','skipped')),
  attempts       integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  locked_at      timestamptz,
  provider_response jsonb,
  last_error     text,
  sent_at        timestamptz,
  read_at        timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (renewal_id, workspace_id) REFERENCES renewals(id, workspace_id) ON DELETE CASCADE
);
CREATE INDEX idx_notif_queue ON notifications(next_attempt_at) WHERE status = 'pending';
CREATE INDEX idx_notif_user ON notifications(user_id, created_at DESC);
CREATE INDEX idx_notif_period ON notifications(renewal_period_id) WHERE status = 'pending';

-- --------------------------------------------------------- audit + config
CREATE TABLE audit_logs (
  id            bigserial PRIMARY KEY,
  workspace_id  uuid REFERENCES workspaces(id) ON DELETE SET NULL,
  actor_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  action        text NOT NULL,
  entity_type   text,
  entity_id     text,
  metadata      jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip            text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_audit_ws ON audit_logs(workspace_id, created_at DESC);
CREATE INDEX idx_audit_action ON audit_logs(action, created_at DESC);

CREATE TABLE system_settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_by  uuid REFERENCES users(id),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
