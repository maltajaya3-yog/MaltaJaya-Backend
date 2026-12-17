import { query, withTransaction } from '../../db.js';
import { ApiError } from '../../utils/http.js';
import { lockPayrollInputs } from '../payroll/payrollLock.js';

const FIELDS = `id, employee_code, full_name, alias_name, employment_type, team_group, daily_rate, hourly_rate, craft_bonus_rate,
  is_active, created_at, updated_at`;

export async function listEmployees({ employment_type = null, status = 'active', search = null }) {
  const { rows } = await query(
    `SELECT ${FIELDS} FROM employees
      WHERE deleted_at IS NULL AND ($1::text IS NULL OR employment_type = $1)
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

// Usulan tarif lembur per jam: tarif harian ÷ 7 jam, dibulatkan ke atas per Rp100 (pola slip gaji pabrik).
export function suggestedHourlyRate(dailyRate) {
  return Math.ceil(dailyRate / 7 / 100) * 100;
}

export async function createEmployee(input) {
  try {
    const { rows: [row] } = await query(
      `INSERT INTO employees (employee_code, full_name, alias_name, employment_type, team_group, daily_rate, hourly_rate,
                             craft_bonus_rate)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${FIELDS}`,
      [input.employee_code, input.full_name, input.alias_name || null, input.employment_type, input.team_group || null,
        input.daily_rate, input.hourly_rate ?? suggestedHourlyRate(input.daily_rate), input.craft_bonus_rate],
    );
    return row;
  } catch (err) {
    throw duplicateCode(err);
  }
}

// Draf payroll membaca absensi sebagai gaji harian dan inspeksi QC sebagai gaji borongan, lalu menahan
// draf bila jenis pekerja saat ini tidak cocok. Karena itu perpindahan jenis (harian <-> borongan) hanya
// boleh setelah semua sumber gaji jenis lama selesai dibayar. Riwayat dan slip lama tidak berubah.
const UNPAID_DATE = (column) => `NOT EXISTS (SELECT 1 FROM payroll_periods pp
  WHERE pp.status = 'paid' AND ${column} BETWEEN pp.start_date AND pp.end_date)`;

async function typeChangeBlocker(client, id) {
  const { rows: [r] } = await client.query(
    `SELECT
       EXISTS (SELECT 1 FROM daily_attendances a WHERE a.employee_id = $1
                 AND (a.work_day_credit > 0 OR a.overtime_hours > 0 OR a.late_minutes > 0 OR a.craft_bonus_eligible)
                 AND ${UNPAID_DATE('a.attendance_date')}) AS attendance,
       EXISTS (SELECT 1 FROM production_qc_records b WHERE b.employee_id = $1 AND b.deleted_at IS NULL
                 AND (b.produced_qty - b.passed_qty - b.rework_qty - b.rejected_qty > 0 OR b.rework_qty > 0)) AS open_batch,
       (EXISTS (SELECT 1 FROM production_qc_events q JOIN production_qc_records b ON b.id = q.batch_id
                WHERE b.employee_id = $1 AND q.event_type = 'inspection' AND q.passed_qty > 0
                  AND ${UNPAID_DATE('q.operation_date')})
        OR EXISTS (SELECT 1 FROM production_stage_events s
                WHERE s.employee_id = $1 AND s.event_type = 'inspection' AND s.passed_qty > 0
                  AND ${UNPAID_DATE('s.operation_date')})) AS piecework,
       EXISTS (SELECT 1 FROM payroll_items i JOIN payroll_periods pp ON pp.id = i.payroll_period_id
                WHERE i.employee_id = $1 AND pp.status <> 'paid' AND pp.deleted_at IS NULL) AS open_slip`,
    [id],
  );
  if (r.open_slip) return 'masih ada slip pada draf payroll yang belum dibayar. Selesaikan atau bayar periode tersebut dulu.';
  if (r.attendance) return 'masih ada absensi yang belum masuk periode payroll yang sudah dibayar.';
  if (r.open_batch) return 'masih ada batch produksi yang menunggu QC atau dalam perbaikan.';
  if (r.piecework) return 'masih ada unit lolos QC yang belum masuk periode payroll yang sudah dibayar.';
  return null;
}

const EDITABLE = ['employee_code', 'full_name', 'alias_name', 'employment_type', 'team_group', 'daily_rate', 'hourly_rate', 'craft_bonus_rate', 'is_active'];

export async function updateEmployee(id, changes) {
  return withTransaction(async (client) => {
    // Tarif dan jenis pekerja dibaca saat menghitung draf payroll: ubah bergantian dengan finalisasi payroll.
    await lockPayrollInputs(client);
    const { rows: [current] } = await client.query(`SELECT ${FIELDS} FROM employees WHERE id = $1 FOR UPDATE`, [id]);
    if (!current) throw new ApiError(404, 'NOT_FOUND', 'Karyawan tidak ditemukan.');

    if (changes.employment_type && changes.employment_type !== current.employment_type) {
      const reason = await typeChangeBlocker(client, id);
      if (reason) {
        throw new ApiError(409, 'EMPLOYEE_IN_USE', `Jenis pekerja belum bisa dipindah: ${reason}`, [{ field: 'employment_type' }]);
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
