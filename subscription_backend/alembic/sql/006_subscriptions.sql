-- Subscriptions, country pricing, Razorpay payments.
-- Additive only: nothing existing is dropped or rewritten. Existing accounts keep working through a complimentary
-- (admin-granted, no end date) Business subscription created at the bottom of this file.

-- ------------------------------------------------------------------ markets (countries we sell in)
CREATE TABLE billing_markets (
  country_code      char(2) PRIMARY KEY CHECK (country_code ~ '^[A-Z]{2}$'),
  name              text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  currency_code     char(3) NOT NULL CHECK (currency_code ~ '^[A-Z]{3}$'),
  calling_code      text CHECK (calling_code IS NULL OR calling_code ~ '^\+[0-9]{1,4}$'),
  tax_label         text CHECK (tax_label IS NULL OR length(tax_label) <= 40),
  tax_rate_percent  numeric(5,2) CHECK (tax_rate_percent IS NULL OR (tax_rate_percent >= 0 AND tax_rate_percent < 100)),
  tax_note          text CHECK (tax_note IS NULL OR length(tax_note) <= 200),
  is_active         boolean NOT NULL DEFAULT true,
  is_default        boolean NOT NULL DEFAULT false,
  sort_order        int NOT NULL DEFAULT 100,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (country_code, currency_code)
);
CREATE UNIQUE INDEX uq_market_default ON billing_markets((true)) WHERE is_default;
CREATE TRIGGER trg_market_updated BEFORE UPDATE ON billing_markets FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ------------------------------------------------------------------ plans (one definition, many market prices)
CREATE TABLE subscription_plans (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq_no            bigint NOT NULL,
  code              text NOT NULL UNIQUE CHECK (code ~ '^[a-z0-9][a-z0-9_-]{1,39}$'),
  name              text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  description       text NOT NULL DEFAULT '' CHECK (length(description) <= 300),
  audience          text NOT NULL DEFAULT 'personal' CHECK (audience IN ('personal','business')),
  limits            jsonb NOT NULL DEFAULT '{}'::jsonb,   -- numeric caps; a missing key means unlimited, 0 means none
  features          jsonb NOT NULL DEFAULT '{}'::jsonb,   -- boolean entitlements
  billing_intervals text[] NOT NULL DEFAULT ARRAY['month','year'] CHECK (billing_intervals <@ ARRAY['month','year'] AND cardinality(billing_intervals) > 0),
  is_published      boolean NOT NULL DEFAULT false,
  is_recommended    boolean NOT NULL DEFAULT false,
  sort_order        int NOT NULL DEFAULT 100,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_subscription_plans_seq ON subscription_plans(seq_no);
CREATE TRIGGER trg_subscription_plans_seq BEFORE INSERT ON subscription_plans FOR EACH ROW EXECUTE FUNCTION assign_record_number('');
CREATE TRIGGER trg_plan_updated BEFORE UPDATE ON subscription_plans FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE plan_prices (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq_no            bigint NOT NULL,
  plan_id           uuid NOT NULL REFERENCES subscription_plans(id) ON DELETE RESTRICT,
  country_code      char(2) NOT NULL,
  currency_code     char(3) NOT NULL,
  billing_interval  text NOT NULL CHECK (billing_interval IN ('month','year')),
  amount_minor      bigint NOT NULL CHECK (amount_minor > 0),
  tax_inclusive     boolean NOT NULL DEFAULT true,
  is_active         boolean NOT NULL DEFAULT true,
  updated_by        uuid REFERENCES operators(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  -- the price currency can only be the market's own currency
  FOREIGN KEY (country_code, currency_code) REFERENCES billing_markets(country_code, currency_code) ON UPDATE RESTRICT ON DELETE RESTRICT
);
CREATE UNIQUE INDEX uq_plan_prices_seq ON plan_prices(seq_no);
CREATE UNIQUE INDEX uq_plan_price_active ON plan_prices(plan_id, country_code, billing_interval) WHERE is_active;
CREATE TRIGGER trg_plan_prices_seq BEFORE INSERT ON plan_prices FOR EACH ROW EXECUTE FUNCTION assign_record_number('');
CREATE TRIGGER trg_plan_price_updated BEFORE UPDATE ON plan_prices FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ------------------------------------------------------------------ registrations waiting for payment
-- No user row exists until the payment is verified, so a pending registration can never sign in.
CREATE TABLE pending_registrations (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq_no            bigint NOT NULL,
  email             varchar(255) NOT NULL,
  full_name         text NOT NULL,
  phone             text NOT NULL,
  password_hash     text,                                  -- wiped when the registration expires or is activated
  resume_token_hash text NOT NULL,                         -- proves the browser that started the registration
  status            text NOT NULL DEFAULT 'pending_payment' CHECK (status IN ('pending_payment','payment_failed','activated','cancelled','expired')),
  plan_id           uuid NOT NULL REFERENCES subscription_plans(id),
  price_id          uuid NOT NULL REFERENCES plan_prices(id),
  requested_country char(2),                               -- what the visitor asked for
  country_code      char(2) NOT NULL,                      -- market actually priced
  currency_code     char(3) NOT NULL,
  billing_interval  text NOT NULL CHECK (billing_interval IN ('month','year')),
  amount_minor      bigint NOT NULL CHECK (amount_minor > 0),
  tax_minor         bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  total_minor       bigint NOT NULL CHECK (total_minor > 0),
  tax_inclusive     boolean NOT NULL,
  timezone          text NOT NULL DEFAULT 'UTC',
  consent_at        timestamptz NOT NULL,
  expires_at        timestamptz NOT NULL,
  user_id           uuid REFERENCES users(id),
  activated_at      timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_pending_registrations_seq ON pending_registrations(seq_no);
-- at most one open registration per mailbox: a repeat attempt refreshes it instead of creating a duplicate
CREATE UNIQUE INDEX uq_pending_registration_open ON pending_registrations(email) WHERE status IN ('pending_payment','payment_failed');
CREATE TRIGGER trg_pending_registrations_seq BEFORE INSERT ON pending_registrations FOR EACH ROW EXECUTE FUNCTION assign_record_number('');
CREATE TRIGGER trg_pending_reg_updated BEFORE UPDATE ON pending_registrations FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ------------------------------------------------------------------ the subscription a user holds
CREATE TABLE subscriptions (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq_no                   bigint NOT NULL,
  user_id                  uuid NOT NULL UNIQUE REFERENCES users(id),
  plan_id                  uuid NOT NULL REFERENCES subscription_plans(id),
  status                   text NOT NULL CHECK (status IN ('pending','trialing','active','past_due','cancelled','expired','payment_failed')),
  billing_model            text NOT NULL CHECK (billing_model IN ('fixed_term','recurring','complimentary')),
  billing_interval         text CHECK (billing_interval IN ('month','year')),
  country_code             char(2),
  currency_code            char(3),
  amount_minor             bigint CHECK (amount_minor IS NULL OR amount_minor >= 0),
  tax_minor                bigint,
  total_minor              bigint,
  current_period_start     timestamptz,
  current_period_end       timestamptz,                    -- NULL only for complimentary subscriptions without an end
  cancel_at_period_end     boolean NOT NULL DEFAULT false,
  cancelled_at             timestamptz,
  provider                 text,
  provider_subscription_id text UNIQUE,                    -- reserved for Razorpay recurring subscriptions (not used by fixed-term)
  started_at               timestamptz NOT NULL DEFAULT now(),
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  CHECK (billing_model = 'complimentary' OR current_period_end IS NOT NULL)
);
CREATE UNIQUE INDEX uq_subscriptions_seq ON subscriptions(seq_no);
CREATE INDEX idx_subscriptions_period_end ON subscriptions(current_period_end) WHERE status IN ('active','past_due','cancelled');
CREATE TRIGGER trg_subscriptions_seq BEFORE INSERT ON subscriptions FOR EACH ROW EXECUTE FUNCTION assign_record_number('');
CREATE TRIGGER trg_subscription_updated BEFORE UPDATE ON subscriptions FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ------------------------------------------------------------------ every payment attempt (immutable price snapshot)
CREATE TABLE subscription_transactions (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq_no               bigint NOT NULL,
  type                 text NOT NULL CHECK (type IN ('initial','renewal','plan_change')),
  registration_id      uuid REFERENCES pending_registrations(id),
  user_id              uuid REFERENCES users(id),
  subscription_id      uuid REFERENCES subscriptions(id),
  customer_email       varchar(255) NOT NULL,
  customer_name        text NOT NULL,
  plan_id              uuid NOT NULL REFERENCES subscription_plans(id),
  plan_snapshot        jsonb NOT NULL,
  price_id             uuid REFERENCES plan_prices(id),
  country_code         char(2) NOT NULL,
  currency_code        char(3) NOT NULL,
  billing_interval     text NOT NULL CHECK (billing_interval IN ('month','year')),
  billing_model        text NOT NULL DEFAULT 'fixed_term' CHECK (billing_model IN ('fixed_term','recurring')),
  amount_minor         bigint NOT NULL CHECK (amount_minor > 0),
  tax_minor            bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  total_minor          bigint NOT NULL CHECK (total_minor > 0),
  tax_inclusive        boolean NOT NULL,
  provider             text NOT NULL DEFAULT 'razorpay',
  provider_order_id    text UNIQUE,
  provider_payment_id  text UNIQUE,
  provider_subscription_id text,
  status               text NOT NULL DEFAULT 'created' CHECK (status IN ('created','pending','authorized','paid','failed','cancelled','refunded','partially_refunded')),
  failure_code         text,
  failure_reason       text,
  payment_method       jsonb,                              -- safe metadata only (method, network, last4, bank, wallet)
  refunded_minor       bigint NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0),
  period_start         timestamptz,                        -- the paid term this transaction bought
  period_end           timestamptz,
  receipt_sent_at      timestamptz,
  failure_notice_sent_at timestamptz,
  paid_at              timestamptz,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  CHECK (total_minor = amount_minor + CASE WHEN tax_inclusive THEN 0 ELSE tax_minor END),
  CHECK (refunded_minor <= total_minor)
);
CREATE UNIQUE INDEX uq_subscription_transactions_seq ON subscription_transactions(seq_no);
CREATE INDEX idx_sub_tx_user ON subscription_transactions(user_id, created_at DESC);
CREATE INDEX idx_sub_tx_registration ON subscription_transactions(registration_id);
CREATE INDEX idx_sub_tx_status ON subscription_transactions(status, created_at DESC);
CREATE TRIGGER trg_subscription_transactions_seq BEFORE INSERT ON subscription_transactions FOR EACH ROW EXECUTE FUNCTION assign_record_number('');
CREATE TRIGGER trg_sub_tx_updated BEFORE UPDATE ON subscription_transactions FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- What was quoted is what was charged: the price columns can never change, and records are never deleted.
CREATE FUNCTION protect_transaction() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'subscription transactions cannot be deleted'; END IF;
  IF NEW.plan_id IS DISTINCT FROM OLD.plan_id OR NEW.plan_snapshot IS DISTINCT FROM OLD.plan_snapshot
     OR NEW.country_code <> OLD.country_code OR NEW.currency_code <> OLD.currency_code OR NEW.billing_interval <> OLD.billing_interval
     OR NEW.amount_minor <> OLD.amount_minor OR NEW.tax_minor <> OLD.tax_minor OR NEW.total_minor <> OLD.total_minor
     OR NEW.tax_inclusive <> OLD.tax_inclusive OR NEW.provider_order_id IS DISTINCT FROM OLD.provider_order_id
     OR NEW.customer_email <> OLD.customer_email THEN
    RAISE EXCEPTION 'the price snapshot of a transaction is immutable';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_sub_tx_protect BEFORE UPDATE OR DELETE ON subscription_transactions FOR EACH ROW EXECUTE FUNCTION protect_transaction();

CREATE TABLE subscription_refunds (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transaction_id     uuid NOT NULL REFERENCES subscription_transactions(id),
  provider_refund_id text NOT NULL UNIQUE,
  amount_minor       bigint NOT NULL CHECK (amount_minor > 0),
  currency_code      char(3) NOT NULL,
  status             text NOT NULL,
  reason             text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_sub_refund_tx ON subscription_refunds(transaction_id);

-- ------------------------------------------------------------------ history
CREATE TABLE subscription_events (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id  uuid REFERENCES subscriptions(id),
  user_id          uuid NOT NULL REFERENCES users(id),
  type             text NOT NULL,                          -- activated, renewed, plan_changed, cancelled, resumed, past_due, expired, expiry_reminder, ...
  from_status      text,
  to_status        text,
  plan_id          uuid REFERENCES subscription_plans(id),
  transaction_id   uuid REFERENCES subscription_transactions(id),
  period_start     timestamptz,
  period_end       timestamptz,
  metadata         jsonb NOT NULL DEFAULT '{}'::jsonb,
  dedupe_key       text UNIQUE,                            -- stops a retried job or webhook from recording or mailing twice
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_sub_events_user ON subscription_events(user_id, created_at DESC);

-- ------------------------------------------------------------------ webhooks (authentic events only)
CREATE TABLE payment_webhook_events (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq_no        bigint NOT NULL,
  provider      text NOT NULL DEFAULT 'razorpay',
  event_id      text NOT NULL,
  event_type    text NOT NULL,
  payload       jsonb NOT NULL,
  status        text NOT NULL DEFAULT 'received' CHECK (status IN ('received','processed','ignored','failed')),
  error         text,
  attempts      int NOT NULL DEFAULT 1,
  received_at   timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz,
  UNIQUE (provider, event_id)
);
CREATE UNIQUE INDEX uq_payment_webhook_events_seq ON payment_webhook_events(seq_no);
CREATE TRIGGER trg_payment_webhook_events_seq BEFORE INSERT ON payment_webhook_events FOR EACH ROW EXECUTE FUNCTION assign_record_number('');

-- ------------------------------------------------------------------ seed: plans, markets, starting prices
-- Starting values. Everything below is edited in Platform admin > Subscriptions; see docs/subscriptions.md.
INSERT INTO billing_markets(country_code, name, currency_code, calling_code, tax_note, is_default, sort_order) VALUES
  ('IN', 'India',          'INR', '+91', 'Prices include applicable taxes.', true, 10),
  ('US', 'United States',  'USD', '+1',  'Applicable taxes are not included.', false, 20),
  ('GB', 'United Kingdom', 'GBP', '+44', 'Prices include applicable taxes.', false, 30);

INSERT INTO subscription_plans(code, name, description, audience, limits, features, is_published, is_recommended, sort_order) VALUES
  ('starter', 'Starter', 'Track your own renewals with the essentials.', 'personal',
   '{"maxActiveRenewals":15,"maxCompanies":0,"maxMembers":1,"maxCustomCategories":3}',
   '{"companyWorkspaces":false,"advancedReports":false,"csvExport":false,"customReminders":false,"pushAlerts":false,"auditHistory":false}',
   true, false, 10),
  ('professional', 'Professional', 'More renewals, custom reminders, browser alerts and full reporting.', 'personal',
   '{"maxActiveRenewals":100,"maxCompanies":0,"maxMembers":1,"maxCustomCategories":25}',
   '{"companyWorkspaces":false,"advancedReports":true,"csvExport":true,"customReminders":true,"pushAlerts":true,"auditHistory":false}',
   true, true, 20),
  ('business', 'Business', 'Company workspaces with a team, roles and an audit history.', 'business',
   '{"maxActiveRenewals":1000,"maxCompanies":5,"maxMembers":25}',
   '{"companyWorkspaces":true,"advancedReports":true,"csvExport":true,"customReminders":true,"pushAlerts":true,"auditHistory":true}',
   true, false, 30);

INSERT INTO plan_prices(plan_id, country_code, currency_code, billing_interval, amount_minor, tax_inclusive)
SELECT p.id, v.cc, v.cur, v.itv, v.amt, v.cc <> 'US'
  FROM (VALUES
    ('starter','IN','INR','month',   14900), ('starter','IN','INR','year',   149900),
    ('professional','IN','INR','month', 39900), ('professional','IN','INR','year', 399900),
    ('business','IN','INR','month',  99900), ('business','IN','INR','year',  999900),
    ('starter','US','USD','month',     299), ('starter','US','USD','year',     2999),
    ('professional','US','USD','month', 799), ('professional','US','USD','year', 7999),
    ('business','US','USD','month',   1999), ('business','US','USD','year',   19999),
    ('starter','GB','GBP','month',     249), ('starter','GB','GBP','year',     2499),
    ('professional','GB','GBP','month', 649), ('professional','GB','GBP','year', 6499),
    ('business','GB','GBP','month',   1599), ('business','GB','GBP','year',   15999)
  ) AS v(code, cc, cur, itv, amt)
  JOIN subscription_plans p ON p.code = v.code;

-- ------------------------------------------------------------------ existing accounts keep working
-- Every account that existed before subscriptions get a complimentary Business subscription with no end date.
-- Platform admins can change or end it later; new customers always go through paid checkout.
INSERT INTO subscriptions(user_id, plan_id, status, billing_model, started_at)
SELECT u.id, (SELECT id FROM subscription_plans WHERE code = 'business'), 'active', 'complimentary', now()
  FROM users u ORDER BY u.created_at, u.id;
INSERT INTO subscription_events(subscription_id, user_id, type, to_status, plan_id, metadata)
SELECT s.id, s.user_id, 'granted', 'active', s.plan_id, '{"reason":"existing account when subscriptions were introduced"}'::jsonb FROM subscriptions s;