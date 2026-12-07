-- Scope 4.3 and section 3: the roles Staff, Accounts, Technician and Viewer, and a staff member assigned to a client.
-- 'member' stays so that existing people keep their access.
ALTER TABLE workspace_members DROP CONSTRAINT workspace_members_role_check;
ALTER TABLE workspace_members ADD CONSTRAINT workspace_members_role_check
  CHECK (role IN ('owner','admin','manager','member','staff','accounts','technician','viewer'));
ALTER TABLE workspace_invitations DROP CONSTRAINT workspace_invitations_role_check;
ALTER TABLE workspace_invitations ADD CONSTRAINT workspace_invitations_role_check
  CHECK (role IN ('admin','manager','member','staff','accounts','technician','viewer'));

ALTER TABLE clients ADD COLUMN assigned_user_id uuid REFERENCES users(id) ON DELETE SET NULL;
CREATE INDEX idx_clients_assigned ON clients(workspace_id, assigned_user_id) WHERE assigned_user_id IS NOT NULL;
