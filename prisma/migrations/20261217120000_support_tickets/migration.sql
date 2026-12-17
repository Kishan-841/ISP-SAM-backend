-- Support tickets mirrored from the retention platform. Read-only in SAM:
-- the retention team owns these rows, the sync job refreshes them.

CREATE TABLE "support_tickets" (
    "id"               UUID         NOT NULL DEFAULT gen_random_uuid(),
    "complaint_no"     TEXT         NOT NULL,
    "account_id"       UUID,
    "circuit_id"       TEXT,
    "user_id"          TEXT,
    "customer_name"    TEXT,
    "status"           TEXT         NOT NULL,
    "is_open"          BOOLEAN      NOT NULL,
    "priority"         TEXT,
    "category"         TEXT,
    "nature_of"        TEXT,
    "type_of"          TEXT,
    "description"      TEXT,
    "assigned_to"      TEXT,
    "added_by"         TEXT,
    "raised_at"        TIMESTAMPTZ(6) NOT NULL,
    "last_updated_at"  TIMESTAMPTZ(6),
    "closed_at"        TIMESTAMPTZ(6),
    "age_hours"        DOUBLE PRECISION,
    "tat_hours"        DOUBLE PRECISION,
    "grievance"        BOOLEAN      NOT NULL DEFAULT false,
    "repeat_info"      JSONB,
    "risk_level"       TEXT,
    "synced_at"        TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "support_tickets_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "support_tickets_complaint_no_key" ON "support_tickets"("complaint_no");
CREATE INDEX "support_tickets_account_id_is_open_idx"  ON "support_tickets"("account_id", "is_open");
CREATE INDEX "support_tickets_circuit_id_idx"          ON "support_tickets"("circuit_id");
CREATE INDEX "support_tickets_last_updated_at_idx"     ON "support_tickets"("last_updated_at");

-- SetNull, not Cascade: a ticket whose account is deleted keeps its circuit
-- id so it can be re-matched later, rather than vanishing.
ALTER TABLE "support_tickets"
  ADD CONSTRAINT "support_tickets_account_id_fkey"
  FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "account_ticket_summaries" (
    "account_id"           UUID NOT NULL,
    "open_count"           INTEGER NOT NULL DEFAULT 0,
    "last_30d_count"       INTEGER NOT NULL DEFAULT 0,
    "lifetime_count"       INTEGER NOT NULL DEFAULT 0,
    "last_raised_at"       TIMESTAMPTZ(6),
    "their_plan"           TEXT,
    "their_bandwidth_mbps" DOUBLE PRECISION,
    "their_priority"       TEXT,
    "their_zone"           TEXT,
    "account_manager"      TEXT,
    "risk_level"           TEXT,
    "risk_urgency"         INTEGER,
    "activation_date"      DATE,
    "expiry_date"          DATE,
    "synced_at"            TIMESTAMPTZ(6),
    "sync_error"           TEXT,

    CONSTRAINT "account_ticket_summaries_pkey" PRIMARY KEY ("account_id")
);

CREATE INDEX "account_ticket_summaries_open_count_idx" ON "account_ticket_summaries"("open_count");

ALTER TABLE "account_ticket_summaries"
  ADD CONSTRAINT "account_ticket_summaries_account_id_fkey"
  FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
