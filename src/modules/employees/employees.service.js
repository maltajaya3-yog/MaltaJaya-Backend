import { query, withTransaction } from '../../db.js';
import { ApiError } from '../../utils/http.js';
import { lockPayrollInputs } from '../payroll/payrollLock.js';

const FIELDS = `id, employee_code, full_name, alias_name, employment_type, team_group, daily_rate, hourly_rate,
  is_active, created_at, updated_at`;

export async function listEmployees({ employment_type = null, status = 'active', search = null }) {
  const { rows } = await query(
    `SELECT ${FIELDS} FROM employees
      WHERE ($1::text IS NULL OR employment_type = $1)
        AND ($2 = 'all' OR is_active = ($2 = 'active'))
        AND ($3::text IS NULL OR full_name ILIKE '%' || $3 || '%' OR employee_code ILIKE '%' || $3 || '%'
             OR alias_name ILIKE '%' || $3 || '%')
      ORDER BY is_active DESC, full_name, employee_code`,
    [employment_type, status, search],
  );
  return rows;
}

function duplicateCode(err) {
  if (err.code === '23505' && String(err.constraint).includes('employee_code')) {
    return new ApiError(409, 'DUPLICATE_CODE', 'Kode karyawan sudah dipakai.', [{ field: 'employee_code' }]);
  }
  return err;
}

export async function createEmployee(input) {
  try {
    const { rows: [row] } = await query(
      `INSERT INTO employees (employee_code, full_name, alias_name, employment_type, team_group, daily_rate, hourly_rate)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${FIELDS}`,
      [input.employee_code, input.full_name, input.alias_name || null, input.employment_type, input.team_group || null,
        input.daily_rate, input.hourly_rate],
    );
    return row;
  } catch (err) {
    throw duplicateCode(err);
  }
}

const EDITABLE = ['employee_code', 'full_name', 'alias_name', 'employment_type', 'team_group', 'daily_rate', 'hourly_rate', 'is_active'];

export async function updateEmployee(id, changes) {
  return withTransaction(async (client) => {
    // Tarif dan jenis pekerja dibaca saat menghitung draf payroll: ubah bergantian dengan finalisasi payroll.
    await lockPayrollInputs(client);
    const { rows: [current] } = await client.query(`SELECT ${FIELDS} FROM employees WHERE id = $1 FOR UPDATE`, [id]);
    if (!current) throw new ApiError(404, 'NOT_FOUND', 'Karyawan tidak ditemukan.');

    if (changes.employment_type && changes.employment_type !== current.employment_type) {
      const { rows: [{ used }] } = await client.query(
        `SELECT EXISTS (SELECT 1 FROM daily_attendances WHERE employee_id = $1)
             OR EXISTS (SELECT 1 FROM production_qc_records WHERE employee_id = $1)
             OR EXISTS (SELECT 1 FROM payroll_items WHERE employee_id = $1) AS used`,
        [id],
      );
      if (used) {
        throw new ApiError(409, 'EMPLOYEE_IN_USE',
          'Jenis pekerja tidak bisa diubah karena sudah punya riwayat absensi, produksi, atau payroll. Tambahkan karyawan baru bila perlu.',
          [{ field: 'employment_type' }]);
      }
    }

    const keys = EDITABLE.filter((k) => k in changes);
    const values = keys.map((k) => (['alias_name', 'team_group'].includes(k) ? changes[k] || null : changes[k]));
    try {
      const { rows: [row] } = await client.query(
        `UPDATE employees SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1 RETURNING ${FIELDS}`,
        [id, ...values],
      );
      return row;
    } catch (err) {
      throw duplicateCode(err);
    }
  });
}
