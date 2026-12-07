-- Scope 4.5.9 and 4.12: what work a service needs, and the visits and compliance tasks of each subscription.
CREATE TABLE service_task_schedules (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  service_id   uuid NOT NULL,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 150),
  kind         text NOT NULL CHECK (kind IN ('visit','compliance')),
  every_months integer CHECK (every_months BETWEEN 1 AND 120),   -- NULL = once per term
  offset_days  integer NOT NULL DEFAULT 0 CHECK (offset_days BETWEEN 0 AND 730),
  checklist    text[] NOT NULL DEFAULT '{}',
  position     integer NOT NULL,
  FOREIGN KEY (service_id, workspace_id) REFERENCES services(id, workspace_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_task_schedules_name ON service_task_schedules(service_id, lower(name));

CREATE TABLE service_tasks (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id     uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  subscription_id  uuid NOT NULL REFERENCES client_subscriptions(id) ON DELETE CASCADE,
  schedule_id      uuid REFERENCES service_task_schedules(id) ON DELETE SET NULL,
  period_no        integer,                       -- which repeat of the schedule this is
  name             text NOT NULL CHECK (length(name) BETWEEN 1 AND 150),
  kind             text NOT NULL CHECK (kind IN ('visit','compliance')),
  due_date         date NOT NULL,
  status           text NOT NULL DEFAULT 'scheduled'
                   CHECK (status IN ('scheduled','confirmed','in_progress','done','missed','rescheduled','cancelled')),
  assigned_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  notes            text,
  checklist        jsonb NOT NULL DEFAULT '{"items": []}',
  completed_at     timestamptz,
  completed_by     uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_service_tasks_period ON service_tasks(subscription_id, schedule_id, period_no) WHERE schedule_id IS NOT NULL;
CREATE INDEX idx_service_tasks_due ON service_tasks(workspace_id, due_date);
CREATE TRIGGER trg_service_tasks_updated BEFORE UPDATE ON service_tasks FOR EACH ROW EXECUTE FUNCTION set_updated_at();
