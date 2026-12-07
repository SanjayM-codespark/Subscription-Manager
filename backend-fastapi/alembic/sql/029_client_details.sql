-- Scope 4.4.1 to 4.4.3: client type, more details, tags and the company's own fields.
ALTER TABLE clients
  ADD COLUMN client_type text CHECK (client_type IN ('company','individual')),
  ADD COLUMN industry    text CHECK (length(industry) <= 100),
  ADD COLUMN whatsapp    text CHECK (length(whatsapp) <= 20),
  ADD COLUMN source      text CHECK (length(source) <= 100),
  ADD COLUMN tags        text[] NOT NULL DEFAULT '{}',
  ADD COLUMN custom      jsonb NOT NULL DEFAULT '{}';

CREATE TABLE client_field_settings (
  workspace_id uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  fields       jsonb NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
