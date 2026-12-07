-- Scope 4.4.11 and 4.11.1: welcome, activation and cancellation emails to clients. Each is off until switched on.
CREATE TABLE client_message_settings (
  workspace_id uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  welcome      boolean NOT NULL DEFAULT false,
  activation   boolean NOT NULL DEFAULT false,
  cancellation boolean NOT NULL DEFAULT false,
  updated_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
