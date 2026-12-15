BEGIN;

-- Premi kerajinan per hari, default Rp10.000 dan bisa diubah per karyawan.
ALTER TABLE employees ADD COLUMN IF NOT EXISTS craft_bonus_rate BIGINT NOT NULL DEFAULT 10000
    CHECK (craft_bonus_rate >= 0);

COMMIT;
