-- 020_subscription_renewals: renew, auto-renew, suspend and resume (scope 4.6.9, 4.6.11, 4.6.12).

ALTER TABLE client_subscriptions ADD COLUMN renewed_from_id uuid REFERENCES client_subscriptions(id) ON DELETE SET NULL;
ALTER TABLE client_subscriptions ADD COLUMN suspended_from date;
ALTER TABLE client_subscriptions ADD COLUMN suspend_reason text;
ALTER TABLE client_subscriptions ADD COLUMN extended_days integer NOT NULL DEFAULT 0 CHECK (extended_days >= 0);
ALTER TABLE client_subscriptions ADD COLUMN pauses jsonb NOT NULL DEFAULT '{"items": []}'::jsonb;

ALTER TABLE client_subscriptions DROP CONSTRAINT client_subscriptions_status_check;
ALTER TABLE client_subscriptions ADD CONSTRAINT client_subscriptions_status_check
  CHECK (status IN ('draft','active','suspended','cancelled'));

-- one live renewal per term; a renewal cancelled before it started no longer counts
CREATE UNIQUE INDEX uq_client_subs_renewal ON client_subscriptions(renewed_from_id)
  WHERE renewed_from_id IS NOT NULL AND (status <> 'cancelled' OR cancel_date > start_date);
CREATE INDEX idx_client_subs_renewed_from ON client_subscriptions(renewed_from_id) WHERE renewed_from_id IS NOT NULL;
