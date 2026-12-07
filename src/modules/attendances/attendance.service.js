import { withTransaction } from '../../db.js';
import { ApiError } from '../../utils/http.js';
import { lockPayrollInputs } from '../payroll/payrollLock.js';

const fields = `a.id, a.employee_id, a.attendance_date::text, a.work_day_credit::text, a.overtime_hours::text,
  a.late_minutes, a.craft_bonus_eligible, a.notes, a.revision`;

async function readDay(client, date) {
  const { rows: [day] } = await client.query(
    `SELECT $1::date > (NOW() AT TIME ZONE 'Asia/Jakarta')::date AS future,
            EXISTS (SELECT 1 FROM payroll_periods
                     WHERE status = 'paid' AND $1::date BETWEEN start_date AND end_date) AS is_locked`,
    [date],
  );
  return day;
}

async function requireOpenDay(client, date) {
  const { future, is_locked } = await readDay(client, date);
  if (future) throw new ApiError(400, 'VALIDATION_ERROR', 'Tanggal absensi tidak boleh melebihi hari ini.');
  if (is_locked) throw new ApiError(409, 'INVALID_STATUS_TRANSITION', 'Absensi terkunci karena periode payroll sudah dibayar.');
}

function sameAttendance(row, input) {
  return Number(row.work_day_credit) === input.work_day_credit && Number(row.overtime_hours) === input.overtime_hours
    && row.late_minutes === input.late_minutes && row.craft_bonus_eligible === input.craft_bonus_eligible
    && row.notes === input.notes;
}

export async function listAttendance(date) {
  return withTransaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const day = await readDay(client, date);
    const { rows } = await client.query(
      `SELECT ${fields}, e.employee_code, e.full_name
         FROM daily_attendances a JOIN employees e ON e.id = a.employee_id
        WHERE a.attendance_date = $1 AND e.employment_type = 'harian' ORDER BY e.full_name, e.employee_code`,
      [date],
    );
    return { attendance_date: date, is_locked: day.is_locked, entries: rows };
  });
}

export async function createAttendance(input, userId) {
  return withTransaction(async (client) => {
    await lockPayrollInputs(client);
    const { employee_id, attendance_date, work_day_credit, overtime_hours, late_minutes, craft_bonus_eligible, notes } = input;
    await requireOpenDay(client, attendance_date);

    const { rows: [existing] } = await client.query(
      `SELECT ${fields} FROM daily_attendances a WHERE a.employee_id = $1 AND a.attendance_date = $2`,
      [employee_id, attendance_date],
    );
    if (existing) {
      if (sameAttendance(existing, input)) return { entry: existing, reused: true };
      throw new ApiError(409, 'REQUEST_CONFLICT', 'Absensi karyawan untuk tanggal ini sudah ada. Buka catatan untuk mengoreksi.');
    }

    const { rowCount } = await client.query(
      "SELECT id FROM employees WHERE id = $1 AND is_active AND employment_type = 'harian' FOR SHARE",
      [employee_id],
    );
    if (!rowCount) throw new ApiError(404, 'NOT_FOUND', 'Karyawan harian aktif tidak ditemukan.');

    const { rows: [entry] } = await client.query(
      `INSERT INTO daily_attendances AS a (employee_id, attendance_date, work_day_credit, overtime_hours,
                                           late_minutes, craft_bonus_eligible, notes, recorded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${fields}`,
      [employee_id, attendance_date, work_day_credit, overtime_hours, late_minutes, craft_bonus_eligible, notes, userId],
    );
    return { entry, reused: false };
  });
}

export async function correctAttendance(id, input) {
  return withTransaction(async (client) => {
    await lockPayrollInputs(client);
    const { rows: [entry] } = await client.query(
      `SELECT ${fields} FROM daily_attendances a JOIN employees e ON e.id = a.employee_id
        WHERE a.id = $1 AND e.employment_type = 'harian' FOR UPDATE OF a`,
      [id],
    );
    if (!entry) throw new ApiError(404, 'NOT_FOUND', 'Catatan absensi tidak ditemukan.');
    await requireOpenDay(client, entry.attendance_date);
    if (sameAttendance(entry, input)) return entry;
    if (entry.revision !== input.revision) {
      throw new ApiError(409, 'REQUEST_CONFLICT', 'Catatan sudah berubah. Muat ulang sebelum mengoreksi.');
    }

    const { work_day_credit, overtime_hours, late_minutes, craft_bonus_eligible, notes } = input;
    const { rows: [updated] } = await client.query(
      `UPDATE daily_attendances a
          SET work_day_credit = $2, overtime_hours = $3, late_minutes = $4, craft_bonus_eligible = $5,
              notes = $6, revision = revision + 1 WHERE a.id = $1 RETURNING ${fields}`,
      [id, work_day_credit, overtime_hours, late_minutes, craft_bonus_eligible, notes],
    );
    return updated;
  });
}

export async function deleteAttendance(id) {
  return withTransaction(async (client) => {
    await lockPayrollInputs(client);
    const { rows: [entry] } = await client.query(
      `SELECT a.id, a.attendance_date::text FROM daily_attendances a JOIN employees e ON e.id = a.employee_id
        WHERE a.id = $1 AND e.employment_type = 'harian' FOR UPDATE OF a`,
      [id],
    );
    if (!entry) throw new ApiError(404, 'NOT_FOUND', 'Catatan absensi tidak ditemukan.');
    await requireOpenDay(client, entry.attendance_date);
    await client.query('DELETE FROM daily_attendances WHERE id = $1', [id]);
    return { id };
  });
}
