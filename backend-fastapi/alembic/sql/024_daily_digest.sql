-- Scope 4.10.13: a morning email to staff and managers. Off until a company switches it on.
CREATE TABLE digest_settings (
  workspace_id uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  enabled      boolean NOT NULL DEFAULT false,
  send_time    text NOT NULL DEFAULT '08:30' CHECK (send_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  updated_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- one row per person per day, so a digest is never sent twice
CREATE TABLE digest_sends (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day          date NOT NULL,
  status       text NOT NULL CHECK (status IN ('sending','sent','nothing','failed')),
  attempts     integer NOT NULL DEFAULT 1,
  error        text,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id, day)
);
