-- Mirror the MSP CRM's own lead form: optional tax details, plus the
-- classification + product subcategories. Sending a classification with at
-- least one subcategory makes the lead arrive there already CATEGORIZED.
ALTER TABLE "msp_lead_dispatches"
  ADD COLUMN IF NOT EXISTS "customer_gstin"  text,
  ADD COLUMN IF NOT EXISTS "customer_state"  text,
  ADD COLUMN IF NOT EXISTS "billing_address" text,
  ADD COLUMN IF NOT EXISTS "classification"  text,
  -- Free text by design: these are MSP's product names, and they add to the
  -- list without asking us.
  ADD COLUMN IF NOT EXISTS "subcategories"   text[] NOT NULL DEFAULT ARRAY[]::text[];

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'msp_lead_dispatches_classification_check') THEN
    ALTER TABLE "msp_lead_dispatches"
      ADD CONSTRAINT "msp_lead_dispatches_classification_check"
      CHECK ("classification" IS NULL OR "classification" IN ('HARDWARE', 'SOFTWARE'));
  END IF;
END $$;
