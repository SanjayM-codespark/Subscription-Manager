-- Scope 4.6.14: automatic client reminders can be paused for chosen subscriptions.
ALTER TABLE client_subscriptions ADD COLUMN reminders_paused boolean NOT NULL DEFAULT false;
