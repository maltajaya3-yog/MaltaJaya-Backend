BEGIN;

CREATE TABLE IF NOT EXISTS production_qc_events (
    id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    batch_id            UUID NOT NULL REFERENCES production_qc_records(id) ON DELETE RESTRICT,
    request_id          UUID NOT NULL,
    event_type          VARCHAR(20) NOT NULL CHECK (event_type IN ('inspection', 'rework_completed')),
    actor_id            UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    operation_date      DATE NOT NULL,
    passed_qty          INTEGER NOT NULL CHECK (passed_qty >= 0),
    rework_qty          INTEGER NOT NULL CHECK (rework_qty >= 0),
    rejected_qty        INTEGER NOT NULL CHECK (rejected_qty >= 0),
    repaired_qty        INTEGER NOT NULL CHECK (repaired_qty >= 0),
    notes               VARCHAR(500),
    request_fingerprint CHAR(64) NOT NULL,
    batch_snapshot      JSONB NOT NULL,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (batch_id, request_id),
    CHECK (
        (event_type = 'inspection' AND repaired_qty = 0 AND (passed_qty > 0 OR rework_qty > 0 OR rejected_qty > 0))
        OR (event_type = 'rework_completed' AND repaired_qty > 0 AND passed_qty = 0 AND rework_qty = 0 AND rejected_qty = 0)
    )
);

CREATE INDEX IF NOT EXISTS idx_production_qc_events_inspection_date
    ON production_qc_events (operation_date DESC, created_at DESC, id DESC) WHERE event_type = 'inspection';

CREATE INDEX IF NOT EXISTS idx_production_qc_events_batch_inspection_date
    ON production_qc_events (batch_id, operation_date DESC, created_at DESC, id DESC) WHERE event_type = 'inspection';

COMMIT;
