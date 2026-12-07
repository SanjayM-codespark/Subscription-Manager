-- The product is for companies: Starter and Professional become company plans beside Business. Prices and trials are unchanged.
UPDATE subscription_plans SET audience = 'business', is_published = true, is_recommended = false,
       description = 'For a small business starting to manage its client subscriptions.',
       limits = limits || '{"maxCompanies": 1, "maxMembers": 2}'::jsonb,
       features = features || '{"companyWorkspaces": true, "auditHistory": false}'::jsonb
 WHERE code = 'starter';

UPDATE subscription_plans SET audience = 'business', is_published = true, is_recommended = true,
       description = 'For a growing team that needs more users and an audit history.',
       limits = limits || '{"maxCompanies": 1, "maxMembers": 8}'::jsonb,
       features = features || '{"companyWorkspaces": true, "auditHistory": true}'::jsonb
 WHERE code = 'professional';

UPDATE subscription_plans SET is_recommended = false, description = 'For larger teams and businesses with several companies.'
 WHERE code = 'business';
