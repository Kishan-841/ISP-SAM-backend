-- MspLeadDispatch — one row per MSP lead a SAM operator raises. The MSP CRM is
-- a separate product from the ISP CRM behind "sam_lead_dispatches": there the
-- SAM picks the BDM up-front, here the MSP TL assigns and we learn the outcome
-- by polling GET /leads?updatedSince=. The "msp_*" columns cache their status
-- object so the list view renders without calling them.
CREATE TABLE IF NOT EXISTS "msp_lead_dispatches" (
  "id"               uuid PRIMARY KEY,
  -- What MSP dedupes on. Equal to "id"; stored so the sync can look a row up
  -- by exactly the value MSP echoes back.
  "external_ref"     text NOT NULL UNIQUE,
  "company_name"     text NOT NULL,
  "contact_person"   text NOT NULL,
  "phone"            text NOT NULL,
  -- NOT NULL unlike an ILL lead's email: MSP rejects a lead without one.
  "email"            text NOT NULL,
  "requirement"      text,
  "notes"            text,
  "send_status"      text NOT NULL,
  "send_error"       text,
  "send_attempts"    integer NOT NULL DEFAULT 0,
  "last_attempt_at"  timestamptz(6),
  "msp_lead_id"      text,
  "msp_status"       text,
  "msp_status_label" text,
  "msp_assigned_to"  text,
  "msp_order_no"     integer,
  "msp_drop_reason"  text,
  "msp_removed_at"   timestamptz(6),
  "msp_synced_at"    timestamptz(6),
  "created_by"       uuid NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT,
  "created_at"       timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at"       timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "msp_lead_dispatches_created_by_idx"
  ON "msp_lead_dispatches" ("created_by");
CREATE INDEX IF NOT EXISTS "msp_lead_dispatches_created_at_idx"
  ON "msp_lead_dispatches" ("created_at");
-- The retry sweep scans for PENDING rows on every tick.
CREATE INDEX IF NOT EXISTS "msp_lead_dispatches_send_status_idx"
  ON "msp_lead_dispatches" ("send_status");

-- send_status is ours, so constrain it. msp_status is deliberately free text:
-- the contract says new statuses may be added and we must keep showing them.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'msp_lead_dispatches_send_status_check') THEN
    ALTER TABLE "msp_lead_dispatches"
      ADD CONSTRAINT "msp_lead_dispatches_send_status_check"
      CHECK ("send_status" IN ('SENT', 'PENDING', 'REJECTED'));
  END IF;
END $$;

-- Where a polling integration left off. The value is always the remote
-- server's own clock, never ours.
CREATE TABLE IF NOT EXISTS "sync_cursors" (
  "key"        text PRIMARY KEY,
  "value"      text NOT NULL,
  "updated_at" timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
