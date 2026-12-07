-- Scope 4.12.4: reminders before a visit or compliance task, to the client and the assigned person.
ALTER TABLE subscription_reminder_rules DROP CONSTRAINT subscription_reminder_rules_rule_type_check;
ALTER TABLE subscription_reminder_rules ADD CONSTRAINT subscription_reminder_rules_rule_type_check
  CHECK (rule_type IN ('renewal','payment','document','task'));
ALTER TABLE client_notification_logs ADD COLUMN task_id uuid REFERENCES service_tasks(id) ON DELETE CASCADE;
