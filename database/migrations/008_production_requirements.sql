BEGIN;

-- Kebutuhan produksi: diajukan Inventory (manual atau dari kekurangan stok saat membuat nota),
-- dikerjakan Produksi lewat batch yang menautkan requirement_id.
CREATE SEQUENCE IF NOT EXISTS production_requirement_number_seq;

CREATE TABLE IF NOT EXISTS production_requirements (
    id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    requirement_code VARCHAR(40) NOT NULL UNIQUE,
    request_date     DATE NOT NULL DEFAULT CURRENT_DATE,
    product_id       UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    requested_qty    INTEGER NOT NULL CHECK (requested_qty > 0),
    source           VARCHAR(20) NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'nota')),
    reference_note   VARCHAR(200),
    created_by       UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    cancelled_at     TIMESTAMPTZ,
    cancelled_by     UUID REFERENCES users(id) ON DELETE RESTRICT,
    cancel_reason    VARCHAR(200),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK ((cancelled_at IS NULL) = (cancelled_by IS NULL))
);

CREATE INDEX IF NOT EXISTS idx_production_requirements_date
    ON production_requirements (request_date DESC, created_at DESC);

DROP TRIGGER IF EXISTS trg_production_requirements_updated_at ON production_requirements;
CREATE TRIGGER trg_production_requirements_updated_at
    BEFORE UPDATE ON production_requirements FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE production_qc_records
    ADD COLUMN IF NOT EXISTS requirement_id UUID REFERENCES production_requirements(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_production_qc_requirement
    ON production_qc_records (requirement_id) WHERE requirement_id IS NOT NULL;

COMMIT;
