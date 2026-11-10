-- workspace-level channel policy: user preferences apply only within what the workspace allows
ALTER TABLE workspaces
  ADD COLUMN notification_channels jsonb NOT NULL DEFAULT '{"email": true, "push": true}'::jsonb;

-- queue recovery / monitoring
CREATE INDEX idx_notif_processing ON notifications(locked_at) WHERE status = 'processing';
CREATE INDEX idx_notif_status_created ON notifications(status, created_at DESC);
