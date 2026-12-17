BEGIN;

-- Kategori kas buatan pengguna (mis. "Bahan baku", "Listrik"), di luar kategori bawaan sistem.
-- Kodenya selalu berawalan 'kat_' supaya tidak bentrok dengan kategori bawaan.
CREATE TABLE IF NOT EXISTS cash_categories (
    code        VARCHAR(40) PRIMARY KEY CHECK (code ~ '^kat_[a-z0-9]+$'),
    direction   VARCHAR(10) NOT NULL CHECK (direction IN ('in', 'out')),
    label       VARCHAR(60) NOT NULL CHECK (BTRIM(label) <> ''),
    created_by  UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_cash_categories_label
    ON cash_categories (direction, LOWER(BTRIM(label)));

-- Kategori transaksi kas boleh bawaan atau kategori buatan pengguna ('kat_...').
ALTER TABLE cash_transactions DROP CONSTRAINT IF EXISTS cash_transactions_category_check;
ALTER TABLE cash_transactions ADD CONSTRAINT cash_transactions_category_check
    CHECK (category IN (
        'penjualan_tunai', 'pelunasan_piutang', 'tambah_modal', 'gaji_payroll',
        'kasbon_karyawan', 'cicilan_kasbon', 'operasional', 'paket_cod', 'lainnya'
    ) OR category ~ '^kat_[a-z0-9]+$');

COMMIT;
