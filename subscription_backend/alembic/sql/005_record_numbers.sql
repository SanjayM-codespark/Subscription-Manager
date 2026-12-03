-- Human-friendly record numbers (1, 2, 3 ...) shown in the "ID" column of every table.
-- UUIDs stay the primary keys (and are what the API uses in URLs); `seq_no` is a display number that is
-- unique within its scope: per workspace, per renewal, per user, or global for platform-level records.
CREATE TABLE record_counters (
  scope   uuid NOT NULL,
  entity  text NOT NULL,
  last    bigint NOT NULL,
  PRIMARY KEY (scope, entity)
);

-- Assigns the next number for the row's scope. The counter row lock serialises concurrent inserts of the same
-- scope; a rolled-back insert releases its number, so numbers have no gaps from failures.
CREATE FUNCTION assign_record_number() RETURNS trigger AS $$
DECLARE
  sc uuid;
  n  bigint;
BEGIN
  sc := COALESCE((to_jsonb(NEW) ->> TG_ARGV[0])::uuid, '00000000-0000-0000-0000-000000000000');
  INSERT INTO record_counters(scope, entity, last) VALUES (sc, TG_TABLE_NAME, 1)
    ON CONFLICT (scope, entity) DO UPDATE SET last = record_counters.last + 1
    RETURNING last INTO n;
  NEW.seq_no := n;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE
  t record;
BEGIN
  FOR t IN SELECT * FROM (VALUES
    ('users', ''), ('workspaces', ''), ('categories', ''), ('notifications', ''),
    ('sessions', 'user_id'), ('devices', 'user_id'),
    ('workspace_members', 'workspace_id'), ('workspace_invitations', 'workspace_id'),
    ('renewals', 'workspace_id'), ('payments', 'workspace_id'), ('renewal_periods', 'renewal_id')
  ) AS v(tbl, scope_col)
  LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN seq_no bigint', t.tbl);
    -- number existing rows oldest first within their scope
    EXECUTE format(
      'UPDATE %1$I x SET seq_no = r.n FROM (
         SELECT id, row_number() OVER (PARTITION BY %2$s ORDER BY created_at, id) AS n FROM %1$I
       ) r WHERE r.id = x.id',
      t.tbl, CASE WHEN t.scope_col = '' THEN '1' ELSE format('%I', t.scope_col) END);
    EXECUTE format(
      'INSERT INTO record_counters(scope, entity, last)
         SELECT COALESCE(%2$s, ''00000000-0000-0000-0000-000000000000''::uuid), %3$L, max(seq_no) FROM %1$I GROUP BY 1',
      t.tbl, CASE WHEN t.scope_col = '' THEN 'NULL::uuid' ELSE format('%I', t.scope_col) END, t.tbl);
    EXECUTE format('ALTER TABLE %I ALTER COLUMN seq_no SET NOT NULL', t.tbl);
    EXECUTE format('CREATE UNIQUE INDEX %I ON %I (%s seq_no)', 'uq_' || t.tbl || '_seq',
      t.tbl, CASE WHEN t.scope_col = '' THEN '' ELSE t.scope_col || ',' END);
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION assign_record_number(%L)',
      'trg_' || t.tbl || '_seq', t.tbl, t.scope_col);
  END LOOP;
END $$;
