BEGIN;

-- Jenis pekerja 'prodo' terpisah dihapus: perajin prodo sekarang jenis 'borongan' dengan bagian (team_group) 'Prodo'.
-- Karyawan prodo lama (bila ada) dipindah ke borongan bagian Prodo. Slip payroll lama bertipe 'prodo' dibiarkan.
UPDATE employees SET employment_type = 'borongan', team_group = 'Prodo', updated_at = NOW()
 WHERE employment_type = 'prodo';

ALTER TABLE employees DROP CONSTRAINT IF EXISTS employees_employment_type_check;
ALTER TABLE employees ADD CONSTRAINT employees_employment_type_check
    CHECK (employment_type IN ('harian', 'borongan'));

COMMIT;
