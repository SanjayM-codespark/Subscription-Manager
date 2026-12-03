-- The time of day reminders are sent, per workspace, in the workspace's own timezone. Until now it was fixed at 09:00,
-- which stays the default, so nothing changes for existing workspaces.
ALTER TABLE workspaces ADD COLUMN reminder_time time NOT NULL DEFAULT '09:00';
