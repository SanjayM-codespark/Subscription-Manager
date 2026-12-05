-- 018_subscription_reminders: reminder rules and message templates for client subscriptions (scope 4.10, 4.11).
-- Separate from reminder_rules (personal renewals) and the client_services reminders, which are unchanged.
-- Automatic sending is OFF until a workspace switches it on.

CREATE TABLE subscription_reminder_settings (
  workspace_id  uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  enabled       boolean NOT NULL DEFAULT false,
  enabled_on    date,      -- nothing that fell due before this day is sent
  min_gap_hours integer NOT NULL DEFAULT 24 CHECK (min_gap_hours BETWEEN 0 AND 720),
  updated_by    uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE subscription_reminder_rules (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name          text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  rule_type     text NOT NULL CHECK (rule_type IN ('renewal','payment')),
  is_default    boolean NOT NULL DEFAULT false,
  send_time     text NOT NULL DEFAULT '09:00' CHECK (send_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  skip_weekends boolean NOT NULL DEFAULT true,
  steps         jsonb NOT NULL DEFAULT '{"items":[]}'::jsonb,   -- {"items":[{offsetDays, template, recipients}]}
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_sub_rules_default ON subscription_reminder_rules(workspace_id, rule_type) WHERE is_default;
CREATE UNIQUE INDEX uq_sub_rules_name ON subscription_reminder_rules(workspace_id, lower(name));

-- NULL = use the next level: subscription, then service, then the workspace's default rule
ALTER TABLE services ADD COLUMN renewal_rule_id uuid REFERENCES subscription_reminder_rules(id) ON DELETE SET NULL;
ALTER TABLE services ADD COLUMN payment_rule_id uuid REFERENCES subscription_reminder_rules(id) ON DELETE SET NULL;
ALTER TABLE client_subscriptions ADD COLUMN renewal_rule_id uuid REFERENCES subscription_reminder_rules(id) ON DELETE SET NULL;
ALTER TABLE client_subscriptions ADD COLUMN payment_rule_id uuid REFERENCES subscription_reminder_rules(id) ON DELETE SET NULL;

-- only the templates a workspace has changed; the rest use the built-in wording
CREATE TABLE message_templates (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  code         text NOT NULL,
  subject      text NOT NULL CHECK (length(subject) BETWEEN 1 AND 250),
  body         text NOT NULL CHECK (length(body) BETWEEN 1 AND 8000),
  updated_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, code)
);

-- one upcoming reminder switched off for one subscription
CREATE TABLE subscription_reminder_skips (
  subscription_id uuid NOT NULL REFERENCES client_subscriptions(id) ON DELETE CASCADE,
  rule_type       text NOT NULL CHECK (rule_type IN ('renewal','payment')),
  offset_days     integer NOT NULL,
  anchor_date     date NOT NULL,
  created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (subscription_id, rule_type, offset_days, anchor_date)
);

ALTER TABLE client_notification_logs ADD COLUMN subscription_id uuid REFERENCES client_subscriptions(id) ON DELETE CASCADE;
ALTER TABLE client_notification_logs ADD COLUMN anchor_date date;
ALTER TABLE client_notification_logs ADD COLUMN message_code text;
