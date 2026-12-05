-- 016_invoice_billing_rows: invoices can charge billing schedule rows of client subscriptions (scope 4.8.2).
-- Additive: invoices for the old client services (service_renewal_id) work as before.

ALTER TABLE invoice_items ADD COLUMN billing_schedule_id uuid REFERENCES billing_schedules(id) ON DELETE SET NULL;
-- one billing row can be on at most one invoice that is not cancelled
CREATE UNIQUE INDEX uq_invoice_items_one_per_billing_row ON invoice_items(billing_schedule_id)
  WHERE billing_schedule_id IS NOT NULL AND NOT is_void;

-- same rule as before; clearing the new link (when its row is deleted) is also allowed on a final invoice
CREATE OR REPLACE FUNCTION invoice_items_guard() RETURNS trigger AS $$
DECLARE
  st text;
BEGIN
  SELECT status INTO st FROM invoices WHERE id = NEW.invoice_id;
  IF st IS NOT NULL AND st <> 'draft' THEN
    IF TG_OP = 'UPDATE' AND (to_jsonb(NEW) - 'is_void' - 'service_id' - 'service_renewal_id' - 'billing_schedule_id')
                          = (to_jsonb(OLD) - 'is_void' - 'service_id' - 'service_renewal_id' - 'billing_schedule_id') THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'the items of an issued invoice cannot be modified' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
