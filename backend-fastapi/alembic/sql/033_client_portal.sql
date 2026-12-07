-- Scope 4.15.1: a client opens their own page through an emailed link. Only a hash of the link's secret is stored.
CREATE TABLE client_portal_links (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  client_id    uuid NOT NULL,
  sent_to      text NOT NULL,
  token_hash   text UNIQUE,          -- set when the email is sent
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  last_used_at timestamptz,
  created_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (client_id, workspace_id) REFERENCES clients(id, workspace_id) ON DELETE CASCADE
);
CREATE INDEX idx_client_portal_links_client ON client_portal_links (client_id);

-- a client sees only the documents staff chose to share
ALTER TABLE client_documents ADD COLUMN portal_visible boolean NOT NULL DEFAULT false;
