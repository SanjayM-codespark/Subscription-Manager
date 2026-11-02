-- The market shown when a visitor's country has no prices is the United States.
-- Only changes the default when a US market exists, so the one-default rule can never be left without a default.
UPDATE billing_markets SET is_default = false WHERE is_default AND EXISTS (SELECT 1 FROM billing_markets WHERE country_code = 'US');
UPDATE billing_markets SET is_default = true WHERE country_code = 'US';
