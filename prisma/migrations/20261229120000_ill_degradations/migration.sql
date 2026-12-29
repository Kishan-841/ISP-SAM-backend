-- ILL degradations pushed by FMS. Read-only mirror in SAM.

CREATE TABLE "ill_degradations" (
    "id"             UUID NOT NULL DEFAULT gen_random_uuid(),
    "fms_id"         INTEGER NOT NULL,
    "state"          TEXT NOT NULL,
    "now_state"      TEXT NOT NULL,
    "degraded_since" TIMESTAMPTZ(6) NOT NULL,
    "detected_at"    TIMESTAMPTZ(6),
    "ended_at"       TIMESTAMPTZ(6),
    "circuit_id"     TEXT,
    "customer_name"  TEXT,
    "priority"       TEXT,
    "designed_paths" TEXT,
    "live_paths"     TEXT,
    "summary"        TEXT,
    "site"           TEXT,
    "switch_name"    TEXT,
    "port"           TEXT,
    "faults"         JSONB,
    "incident"       JSONB,
    "account_id"     UUID,
    "last_event_at"  TIMESTAMPTZ(6) NOT NULL,
    "created_at"     TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at"     TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "ill_degradations_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ill_degradations_fms_id_key"          ON "ill_degradations"("fms_id");
CREATE INDEX "ill_degradations_account_id_state_idx"       ON "ill_degradations"("account_id", "state");
CREATE INDEX "ill_degradations_state_degraded_since_idx"   ON "ill_degradations"("state", "degraded_since");
CREATE INDEX "ill_degradations_circuit_id_idx"             ON "ill_degradations"("circuit_id");

-- SetNull, not Cascade: a degradation whose account is deleted keeps its
-- circuit id so it can be re-matched, rather than disappearing.
ALTER TABLE "ill_degradations"
  ADD CONSTRAINT "ill_degradations_account_id_fkey"
  FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
