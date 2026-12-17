BEGIN;

-- Arsip (soft delete) untuk pelanggan, batch produksi, draf payroll, dan karyawan.
-- Data yang diarsipkan disembunyikan dari menu, bisa dipulihkan dari halaman Arsip, dan dihapus permanen
-- otomatis setelah masa simpan (app_settings.archive_retention_days) bila tidak punya riwayat transaksi.
ALTER TABLE customers ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS deleted_by UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS delete_reason TEXT;

ALTER TABLE production_qc_records ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE production_qc_records ADD COLUMN IF NOT EXISTS deleted_by UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE production_qc_records ADD COLUMN IF NOT EXISTS delete_reason TEXT;

ALTER TABLE payroll_periods ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE payroll_periods ADD COLUMN IF NOT EXISTS deleted_by UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE payroll_periods ADD COLUMN IF NOT EXISTS delete_reason TEXT;

ALTER TABLE employees ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS deleted_by UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE employees ADD COLUMN IF NOT EXISTS delete_reason TEXT;

CREATE INDEX IF NOT EXISTS idx_customers_deleted_at ON customers (deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_production_qc_records_deleted_at ON production_qc_records (deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payroll_periods_deleted_at ON payroll_periods (deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_employees_deleted_at ON employees (deleted_at) WHERE deleted_at IS NOT NULL;

-- Pengaturan aplikasi sederhana (kunci → nilai teks).
CREATE TABLE IF NOT EXISTS app_settings (
    key         VARCHAR(60) PRIMARY KEY,
    value       TEXT NOT NULL,
    updated_by  UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Masa simpan arsip dalam hari sebelum dihapus permanen otomatis; 0 = tidak pernah dihapus otomatis.
INSERT INTO app_settings (key, value) VALUES ('archive_retention_days', '30')
ON CONFLICT (key) DO NOTHING;

COMMIT;
