-- Free trials without payment details (Option A). Additive: nothing existing is dropped or rewritten.
-- A trial is a subscription row with billing_model = 'trial'. Paying converts the same row to a fixed-term subscription,
-- so trials and paid plans share one subscription, entitlement and payment architecture.

-- ------------------------------------------------------------------ plan: trial configuration
ALTER TABLE subscription_plans
  ADD COLUMN trial_enabled       boolean NOT NULL DEFAULT false,
  ADD COLUMN trial_days          int     NOT NULL DEFAULT 7 CHECK (trial_days BETWEEN 1 AND 365),
  ADD COLUMN trial_duration_unit text    NOT NULL DEFAULT 'day' CHECK (trial_duration_unit = 'day'),
  -- availability: the markets (countries) in which the trial is offered; NULL = every market that has a price
  ADD COLUMN trial_countries     text[]  CHECK (trial_countries IS NULL OR cardinality(trial_countries) > 0);

-- ------------------------------------------------------------------ subscription: trial + paid dates, snapshots
ALTER TABLE subscriptions
  ADD COLUMN trial_plan_id        uuid REFERENCES subscription_plans(id),
  ADD COLUMN trial_started_at     timestamptz,
  ADD COLUMN trial_ends_at        timestamptz,
  ADD COLUMN trial_days_snapshot  int CHECK (trial_days_snapshot IS NULL OR trial_days_snapshot > 0),   -- duration promised at sign-up
  ADD COLUMN trial_extended_days  int NOT NULL DEFAULT 0 CHECK (trial_extended_days >= 0),
  ADD COLUMN trial_entitlements   jsonb,                                                                  -- plan limits + features at sign-up
  ADD COLUMN trial_converted_at   timestamptz,
  ADD COLUMN paid_started_at      timestamptz,
  ADD COLUMN paid_ends_at         timestamptz,
  ADD COLUMN price_id             uuid REFERENCES plan_prices(id),                                         -- the price quoted when the trial started
  ADD COLUMN admin_hold           boolean NOT NULL DEFAULT false,                                          -- suspended/cancelled by an operator: payment cannot lift it
  ADD COLUMN hold_reason          text;

ALTER TABLE subscriptions DROP CONSTRAINT subscriptions_status_check;
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_status_check
  CHECK (status IN ('pending','trialing','active','past_due','grace_period','cancelled','expired','suspended','payment_failed'));
ALTER TABLE subscriptions DROP CONSTRAINT subscriptions_billing_model_check;
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_billing_model_check
  CHECK (billing_model IN ('fixed_term','recurring','complimentary','trial'));
ALTER TABLE subscriptions DROP CONSTRAINT subscriptions_check;
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_check
  CHECK (billing_model IN ('complimentary','trial') OR current_period_end IS NOT NULL);
-- a trial row is always in one of the trial states, and a started trial always has its dates
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_trial_shape CHECK (
  billing_model <> 'trial' OR (
    status IN ('pending','trialing','grace_period','expired','suspended','cancelled')
    AND (status IN ('pending','cancelled') OR (trial_started_at IS NOT NULL AND trial_ends_at IS NOT NULL AND trial_ends_at > trial_started_at AND trial_days_snapshot IS NOT NULL))));
CREATE INDEX idx_subscriptions_trial_end ON subscriptions(trial_ends_at) WHERE billing_model = 'trial';
CREATE INDEX idx_subscriptions_trial_started ON subscriptions(trial_started_at) WHERE trial_started_at IS NOT NULL;

-- Every status change of a trial is checked by the database as well as by the application. Paying (the row stops being
-- a trial and becomes 'active') is the only way out of 'expired', and it can never lift an operator hold.
CREATE FUNCTION guard_trial_transition() RETURNS trigger AS $$
BEGIN
  IF OLD.billing_model <> 'trial' OR OLD.status = NEW.status AND NEW.billing_model = 'trial' THEN RETURN NEW; END IF;
  IF NEW.billing_model <> 'trial' THEN
    IF OLD.admin_hold THEN RAISE EXCEPTION 'a trial on hold cannot be converted by payment'; END IF;
    IF NEW.status <> 'active' THEN RAISE EXCEPTION 'a trial converts only to an active subscription'; END IF;
    RETURN NEW;
  END IF;
  IF NOT (
       (OLD.status = 'pending'      AND NEW.status IN ('trialing','cancelled'))
    OR (OLD.status = 'trialing'     AND NEW.status IN ('grace_period','expired','suspended','cancelled'))
    OR (OLD.status = 'grace_period' AND NEW.status IN ('trialing','expired','suspended','cancelled'))
    OR (OLD.status = 'expired'      AND NEW.status IN ('trialing','grace_period','suspended','cancelled'))
    OR (OLD.status = 'suspended'    AND NEW.status IN ('trialing','grace_period','expired','cancelled'))
  ) THEN
    RAISE EXCEPTION 'trial status cannot change from % to %', OLD.status, NEW.status;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_subscription_trial_guard BEFORE UPDATE ON subscriptions FOR EACH ROW EXECUTE FUNCTION guard_trial_transition();

-- ------------------------------------------------------------------ mailbox identity used to stop repeated trials
-- lower-case, without a +tag; Gmail ignores dots, so they are removed for gmail.com and googlemail.com only
CREATE FUNCTION normalize_email(e text) RETURNS text AS $$
  SELECT CASE WHEN split_part(lower(e), '@', 2) IN ('gmail.com', 'googlemail.com')
              THEN replace(split_part(split_part(lower(e), '@', 1), '+', 1), '.', '') || '@gmail.com'
              ELSE split_part(split_part(lower(e), '@', 1), '+', 1) || '@' || split_part(lower(e), '@', 2) END
$$ LANGUAGE sql IMMUTABLE;
CREATE INDEX idx_users_normalized_email ON users (normalize_email(email::text));

-- ------------------------------------------------------------------ one trial per customer, even if the records are recreated
CREATE TABLE trial_history (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  normalized_email text NOT NULL UNIQUE,         -- lower-case, no +tag; no dots for gmail
  user_id          uuid NOT NULL REFERENCES users(id),
  subscription_id  uuid REFERENCES subscriptions(id),
  plan_id          uuid REFERENCES subscription_plans(id),
  country_code     char(2),
  trial_days       int NOT NULL,
  started_at       timestamptz NOT NULL DEFAULT now(),
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_trial_history_user ON trial_history(user_id);
CREATE FUNCTION protect_trial_history() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'trial history cannot be changed or deleted'; END $$ LANGUAGE plpgsql;
CREATE TRIGGER trg_trial_history_protect BEFORE DELETE OR UPDATE OF normalized_email, user_id, started_at ON trial_history FOR EACH ROW EXECUTE FUNCTION protect_trial_history();

-- ------------------------------------------------------------------ operator extensions (always with a reason)
CREATE TABLE trial_extensions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL REFERENCES subscriptions(id),
  operator_id     uuid NOT NULL REFERENCES operators(id),
  days            int NOT NULL CHECK (days BETWEEN 1 AND 90),
  reason          text NOT NULL CHECK (length(reason) BETWEEN 5 AND 500),
  previous_end    timestamptz NOT NULL,
  new_end         timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_trial_extensions_sub ON trial_extensions(subscription_id, created_at DESC);

-- ------------------------------------------------------------------ reminder history (one row per kind and channel; the unique key stops duplicates)
CREATE TABLE trial_notifications (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL REFERENCES subscriptions(id),
  user_id         uuid NOT NULL REFERENCES users(id),
  kind            text NOT NULL CHECK (kind IN ('before_expiry','on_expiry','after_expiry','converted')),
  days_offset     int NOT NULL DEFAULT 0,                   -- days before the end (before_expiry) or after it (after_expiry)
  channel         text NOT NULL CHECK (channel IN ('email','in_app','push')),
  recipient       text NOT NULL,
  title           text NOT NULL,
  body            text NOT NULL,
  trial_end       timestamptz NOT NULL,                     -- the end date this reminder was planned for (an extension plans new ones)
  scheduled_for   timestamptz NOT NULL,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','sent','failed','skipped','cancelled')),
  attempts        int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  locked_at       timestamptz,
  last_error      text,
  sent_at         timestamptz,
  read_at         timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (subscription_id, kind, days_offset, channel, trial_end)
);
CREATE INDEX idx_trial_notifications_due ON trial_notifications(scheduled_for) WHERE status IN ('pending','processing');
CREATE INDEX idx_trial_notifications_user ON trial_notifications(user_id, created_at DESC);

-- ------------------------------------------------------------------ a paid trial conversion is its own transaction type
ALTER TABLE subscription_transactions DROP CONSTRAINT subscription_transactions_type_check;
ALTER TABLE subscription_transactions ADD CONSTRAINT subscription_transactions_type_check
  CHECK (type IN ('initial','renewal','plan_change','trial_conversion'));
