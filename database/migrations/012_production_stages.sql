BEGIN;

-- QC per proses (permintaan PIC): setiap batch diperiksa di 5 proses — Cetak, Prodo, Cat (borongan, per perajin,
-- bisa lebih dari satu perajin) lalu Rias dan Plastik (harian, cukup total). Tiap proses harus lolos sebanyak
-- jumlah batch. Batch tetap di antrean QC sampai kelima proses lengkap.
--
-- Batch lama (sebelum migrasi ini) tetap memakai alur QC lama: uses_stages = FALSE.
ALTER TABLE production_qc_records ADD COLUMN IF NOT EXISTS uses_stages BOOLEAN;
UPDATE production_qc_records SET uses_stages = FALSE WHERE uses_stages IS NULL;
ALTER TABLE production_qc_records ALTER COLUMN uses_stages SET DEFAULT TRUE;
ALTER TABLE production_qc_records ALTER COLUMN uses_stages SET NOT NULL;

-- Batch lama yang belum pernah diperiksa QC sama sekali aman dipindah ke alur per proses.
UPDATE production_qc_records b SET uses_stages = TRUE
 WHERE NOT b.uses_stages AND b.passed_qty = 0 AND b.rework_qty = 0 AND b.rejected_qty = 0
   AND NOT EXISTS (SELECT 1 FROM production_qc_events e WHERE e.batch_id = b.id);

-- Waktu kelima proses lolos penuh (batch pindah ke riwayat QC).
ALTER TABLE production_qc_records ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;

-- Untuk batch per proses: passed_qty = lolos Plastik (yang sudah masuk stok), rework_qty = total unit yang sedang
-- diperbaiki di semua proses (bisa melebihi jumlah batch), rejected_qty = 0. Batasan jumlah lama hanya untuk batch lama.
ALTER TABLE production_qc_records DROP CONSTRAINT IF EXISTS production_qc_records_check;
ALTER TABLE production_qc_records DROP CONSTRAINT IF EXISTS production_qc_records_qty_check;
ALTER TABLE production_qc_records ADD CONSTRAINT production_qc_records_qty_check
    CHECK (uses_stages OR passed_qty + rework_qty + rejected_qty <= produced_qty);

CREATE TABLE IF NOT EXISTS production_stage_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    batch_id        UUID NOT NULL REFERENCES production_qc_records(id) ON DELETE RESTRICT,
    -- Satu kali simpan (form QC / perbaikan) = satu request_id, bisa berisi beberapa baris (proses & perajin).
    request_id      UUID NOT NULL,
    event_type      VARCHAR(20) NOT NULL CHECK (event_type IN ('inspection', 'rework_completed')),
    stage           VARCHAR(10) NOT NULL CHECK (stage IN ('cetak', 'prodo', 'cat', 'rias', 'plastik')),
    employee_id     UUID REFERENCES employees(id) ON DELETE RESTRICT,
    passed_qty      INTEGER NOT NULL DEFAULT 0 CHECK (passed_qty >= 0),
    rework_qty      INTEGER NOT NULL DEFAULT 0 CHECK (rework_qty >= 0),
    repaired_qty    INTEGER NOT NULL DEFAULT 0 CHECK (repaired_qty >= 0),
    actor_id        UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    operation_date  DATE NOT NULL,
    notes           VARCHAR(500),
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (
        (event_type = 'inspection' AND repaired_qty = 0 AND passed_qty + rework_qty > 0)
        OR (event_type = 'rework_completed' AND repaired_qty > 0 AND passed_qty = 0 AND rework_qty = 0)
    ),
    -- Pemeriksaan Cetak/Prodo/Cat wajib menyebut perajin (dasar gaji borongan); Rias/Plastik tanpa nama.
    CHECK (event_type = 'rework_completed' OR (stage IN ('cetak', 'prodo', 'cat')) = (employee_id IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_production_stage_events_batch
    ON production_stage_events (batch_id, stage);
CREATE INDEX IF NOT EXISTS idx_production_stage_events_request
    ON production_stage_events (batch_id, request_id);
CREATE INDEX IF NOT EXISTS idx_production_stage_events_payroll
    ON production_stage_events (operation_date, employee_id) WHERE event_type = 'inspection' AND passed_qty > 0;

COMMIT;
