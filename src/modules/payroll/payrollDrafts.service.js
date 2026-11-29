import { withTransaction } from '../../db.js';
import { ApiError } from '../../utils/http.js';
import { lockPayrollInputs } from './payrollLock.js';

const jakartaToday = "(NOW() AT TIME ZONE 'Asia/Jakarta')::date";
const periodFields = 'id, period_name, start_date::text, end_date::text, status';

const payrollInputsSql = `
  WITH attendance AS (
    SELECT e.id AS employee_id, e.employee_code, e.employment_type,
           'harian' AS payroll_type, SUM(a.work_day_credit)::text AS days_worked, 0 AS qc_passed_units,
           ROUND(SUM(a.work_day_credit) * e.daily_rate)::text AS base_pay,
           CASE
             WHEN e.employment_type <> 'harian' THEN 'Jenis pekerja pada absensi perlu diperiksa.'
             WHEN BOOL_OR(a.overtime_hours > 0 OR a.late_minutes > 0 OR a.craft_bonus_eligible)
               THEN 'Absensi memuat lembur, telat, atau premi. Aturan perhitungan komponen tersebut perlu dikonfirmasi.'
             WHEN e.daily_rate <= 0 AND SUM(a.work_day_credit) > 0 THEN 'Tarif harian belum diisi.'
           END AS blocked_reason,
           JSONB_BUILD_OBJECT('daily_rate', e.daily_rate, 'attendance_ids',
             JSONB_AGG(a.id ORDER BY a.attendance_date, a.id)) AS source_details
      FROM daily_attendances a JOIN employees e ON e.id = a.employee_id
     WHERE a.attendance_date BETWEEN $1 AND $2
     GROUP BY e.id
    HAVING SUM(a.work_day_credit) > 0 OR BOOL_OR(a.overtime_hours > 0 OR a.late_minutes > 0 OR a.craft_bonus_eligible)
  ), inspections AS (
    SELECT b.employee_id, p.sku_code, p.piecework_rate, SUM(q.passed_qty) AS quantity,
           JSONB_AGG(q.id ORDER BY q.operation_date, q.id) AS event_ids
      FROM production_qc_events q
      JOIN production_qc_records b ON b.id = q.batch_id
      JOIN products p ON p.id = b.product_id
     WHERE q.event_type = 'inspection' AND q.passed_qty > 0 AND q.operation_date BETWEEN $1 AND $2
     GROUP BY b.employee_id, p.id
  ), piecework AS (
    SELECT q.employee_id, e.employee_code, e.employment_type, 'borongan' AS payroll_type,
           '0' AS days_worked, SUM(q.quantity)::bigint AS qc_passed_units,
           SUM(q.quantity::numeric * q.piecework_rate)::text AS base_pay,
           CASE
             WHEN e.employment_type IS DISTINCT FROM 'borongan' THEN 'Perajin pada hasil inspeksi QC perlu diperiksa.'
             WHEN BOOL_OR(q.piecework_rate <= 0) THEN 'Tarif borongan produk belum diisi.'
           END AS blocked_reason,
           JSONB_BUILD_OBJECT('products', JSONB_AGG(JSONB_BUILD_OBJECT(
             'sku', q.sku_code, 'rate', q.piecework_rate, 'quantity', q.quantity, 'inspection_ids', q.event_ids
           ) ORDER BY q.sku_code)) AS source_details
      FROM inspections q LEFT JOIN employees e ON e.id = q.employee_id
     GROUP BY q.employee_id, e.id
  )
  SELECT * FROM attendance
  UNION ALL SELECT * FROM piecework
  UNION ALL
  SELECT NULL, NULL, NULL, NULL, '0', 0, '0',
         'Ada batch QC lama tanpa rincian inspeksi pada periode ini. Periksa riwayat batch sebelum membuat rekap.',
         NULL
   WHERE EXISTS (
     SELECT 1 FROM production_qc_records b
      WHERE COALESCE((b.qc_at AT TIME ZONE 'Asia/Jakarta')::date, b.production_date) BETWEEN $1 AND $2
        AND b.passed_qty > COALESCE((SELECT SUM(q.passed_qty) FROM production_qc_events q
                                    WHERE q.batch_id = b.id AND q.event_type = 'inspection'), 0)
   )`;

async function calculateSlips(client, period) {
  const { rows } = await client.query(payrollInputsSql, [period.start_date, period.end_date]);
  if (!rows.length) throw new ApiError(422, 'PAYROLL_INPUT_INCOMPLETE', 'Periode ini belum memiliki absensi atau unit yang lolos QC.');
  const blocked = rows.find((row) => row.blocked_reason);
  if (blocked) {
    const worker = blocked.employee_code ? ` (${blocked.employee_code})` : '';
    throw new ApiError(422, 'PAYROLL_INPUT_INCOMPLETE', blocked.blocked_reason + worker);
  }

  const slips = rows.map((row) => ({ ...row, base_pay: Number(row.base_pay) }));
  const total = slips.reduce((amount, slip) => amount + slip.base_pay, 0);
  if (total <= 0) throw new ApiError(422, 'PAYROLL_INPUT_INCOMPLETE', 'Total gaji pada periode ini masih nol.');
  if (!Number.isSafeInteger(total) || slips.some((slip) =>
    Number(slip.days_worked) > 999.99 || slip.qc_passed_units > 2147483647)) {
    throw new ApiError(422, 'PAYROLL_INPUT_INCOMPLETE', 'Nominal atau volume sumber melampaui kapasitas rekap.');
  }
  return slips;
}

export async function verifyGeneratedInputs(client, period, slips) {
  const generated = slips.filter((item) => item.source_details !== null);
  if (!generated.length) return;

  const calculated = await calculateSlips(client, period);
  const byEmployee = new Map(calculated.map((item) => [item.employee_id, item]));
  if (calculated.length !== slips.length || slips.some((item) => {
    const fresh = byEmployee.get(item.employee_id);
    return !fresh || item.net_pay !== fresh.base_pay || Number(item.days_worked) !== Number(fresh.days_worked)
      || item.qc_passed_units !== fresh.qc_passed_units || item.payroll_type !== fresh.payroll_type
      || JSON.stringify(item.source_details) !== JSON.stringify(fresh.source_details);
  })) {
    throw new ApiError(409, 'REQUEST_CONFLICT', 'Data sumber slip berubah. Hitung ulang draf sebelum mencatat pembayaran.');
  }
}

async function writeSlips(client, id, slips) {
  await client.query(
    `INSERT INTO payroll_items (payroll_period_id, employee_id, payroll_type, days_worked, qc_passed_units,
                                base_pay, gross_pay, net_pay, source_details)
     SELECT $1, employee_id, payroll_type, days_worked, qc_passed_units, base_pay, base_pay, base_pay, source_details
       FROM JSONB_TO_RECORDSET($2::jsonb) AS slip(
         employee_id uuid, payroll_type text, days_worked numeric, qc_passed_units integer,
         base_pay bigint, source_details jsonb
       )`, [id, JSON.stringify(slips)],
  );
}

export async function createPayrollDraft({ request_id, start_date, end_date }, userId) {
  return withTransaction(async (client) => {
    // Satu generator periode pada satu waktu agar rentang yang tumpang tindih tidak tercatat.
    await lockPayrollInputs(client);
    const { rows: [existing] } = await client.query(
      `SELECT ${periodFields}, created_by FROM payroll_periods WHERE id = $1`, [request_id],
    );
    if (existing) {
      const { created_by, ...period } = existing;
      if (created_by !== userId || period.start_date !== start_date || period.end_date !== end_date) {
        throw new ApiError(409, 'REQUEST_CONFLICT', 'ID permintaan sudah dipakai untuk periode lain.');
      }
      return { period, reused: true };
    }

    const { rows: [eligibility] } = await client.query(
      `SELECT
        $2::date < ${jakartaToday} AS closed,
        EXISTS(SELECT 1 FROM payroll_periods WHERE start_date <= $2::date AND end_date >= $1::date) AS overlapping`,
      [start_date, end_date],
    );
    if (!eligibility.closed) throw new ApiError(409, 'INVALID_STATUS_TRANSITION', 'Pilih periode yang sudah berakhir.');
    if (eligibility.overlapping) throw new ApiError(409, 'REQUEST_CONFLICT', 'Rentang tanggal bertumpang tindih dengan periode payroll tersimpan.');

    const slips = await calculateSlips(client, { start_date, end_date });
    const { rows: [period] } = await client.query(
      `INSERT INTO payroll_periods (id, period_name, start_date, end_date, created_by)
       VALUES ($1, $2, $3, $4, $5) RETURNING ${periodFields}`,
      [request_id, `Payroll ${start_date} – ${end_date}`, start_date, end_date, userId],
    );
    await writeSlips(client, period.id, slips);
    return { period, reused: false };
  });
}

export async function recalculatePayrollDraft(id) {
  return withTransaction(async (client) => {
    await lockPayrollInputs(client);
    const { rows: [period] } = await client.query(
      `SELECT ${periodFields} FROM payroll_periods WHERE id = $1 FOR UPDATE`, [id],
    );
    if (!period) throw new ApiError(404, 'NOT_FOUND', 'Periode payroll tidak ditemukan.');
    const { rows: [summary] } = await client.query(
      `SELECT BOOL_AND(source_details IS NOT NULL) AS generated FROM payroll_items WHERE payroll_period_id = $1`, [id],
    );
    if (period.status !== 'draft' || !summary.generated) {
      throw new ApiError(409, 'INVALID_STATUS_TRANSITION', 'Hitung ulang hanya tersedia untuk draf yang dibuat dari absensi dan inspeksi QC.');
    }
    const slips = await calculateSlips(client, period);
    await client.query('DELETE FROM payroll_items WHERE payroll_period_id = $1', [id]);
    await writeSlips(client, id, slips);
    return period;
  });
}
