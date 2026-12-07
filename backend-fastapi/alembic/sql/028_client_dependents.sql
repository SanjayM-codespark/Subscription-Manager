-- Scope 4.4.12: dependents under a client (students under a parent, sites under a company, units under a landlord).
CREATE TABLE client_dependents (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  client_id    uuid NOT NULL,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
  kind         text CHECK (length(kind) <= 50),      -- student, unit, site ... in the company's own words
  notes        text CHECK (length(notes) <= 1000),
  created_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (client_id, workspace_id) REFERENCES clients(id, workspace_id) ON DELETE CASCADE,
  UNIQUE (id, client_id)
);
CREATE UNIQUE INDEX uq_client_dependents_name ON client_dependents (client_id, lower(name));

-- the pair keeps a subscription from pointing at another client's dependent
ALTER TABLE client_subscriptions ADD COLUMN dependent_id uuid;
ALTER TABLE client_subscriptions ADD CONSTRAINT fk_subscription_dependent
  FOREIGN KEY (dependent_id, client_id) REFERENCES client_dependents(id, client_id);
