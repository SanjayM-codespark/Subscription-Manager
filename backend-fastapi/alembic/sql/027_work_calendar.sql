-- Scope 4.2.5 and 4.10.5: the company's working days and public holidays, used to move reminders off days off.
-- weekdays: 0 = Monday ... 6 = Sunday
CREATE TABLE work_weeks (
  workspace_id uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  working_days integer[] NOT NULL CHECK (cardinality(working_days) BETWEEN 1 AND 7 AND working_days <@ ARRAY[0,1,2,3,4,5,6]),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public_holidays (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  day          date NOT NULL,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  UNIQUE (workspace_id, day)
);
