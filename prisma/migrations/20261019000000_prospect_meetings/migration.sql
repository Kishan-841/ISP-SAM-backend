-- Prospect meetings: a MOM can now be logged against a typed-in company that
-- is not (yet) a customer in SAM. account_id becomes nullable and the
-- prospect's details live on the meeting row itself.
ALTER TABLE "meetings" ALTER COLUMN "account_id" DROP NOT NULL;

ALTER TABLE "meetings" ADD COLUMN "prospect_company" TEXT;
ALTER TABLE "meetings" ADD COLUMN "prospect_contact_name" TEXT;
ALTER TABLE "meetings" ADD COLUMN "prospect_phone" TEXT;
ALTER TABLE "meetings" ADD COLUMN "prospect_email" TEXT;

-- Prospect meetings have no account, so the creator is how they reach the
-- right SAM's numbers and scoping queries.
CREATE INDEX "meetings_created_by_idx" ON "meetings"("created_by");
