import { withTransaction } from '../../db.js';
import { ApiError } from '../../utils/http.js';
import { lockPayrollInputs } from './payrollLock.js';

const jakartaToday = "(NOW() AT TIME ZONE 'Asia/Jakarta')::date";
const periodFields = 'id, period_name, start_date::text, end_date::text, status';

// Aturan premi kerajinan Studio Malta: dihitung per minggu Sabtu–Jumat, Rp premi per hari masuk yang dicentang.
// Telat lebih dari toleransi ini (0 = telat 1 menit pun) atau tidak masuk penuh di hari kerja (absen, izin, atau
// pulang lebih awal dari jam kerja studio hari itu)
// menghanguskan premi
// seminggu itu saja; minggu lain dalam periode tetap dihitung sendiri.
export const CRAFT_BONUS_LATE_TOLERANCE_MINUTES = 0;

// Awal minggu premi (Sabtu) untuk sebuah tanggal: ISODOW Sabtu = 6 → mundur 0 hari, Jumat = 5 → mundur 6 hari.
const premiWeekStart = (col) => `(${col} - ((EXTRACT(ISODOW FROM ${col})::int + 1) % 7))`;

const payrollInputsSql = `
  WITH period_rows AS (
    SELECT a.*, ${premiWeekStart('a.attendance_date')} AS week_start
      FROM daily_attendances a JOIN employees e ON e.id = a.employee_id
     WHERE a.attendance_date BETWEEN $1 AND $2 AND e.employment_type = 'harian'
  ), workdays AS (
    -- Hari kerja = selain Minggu, dan ada minimal satu pekerja harian yang masuk (hari studio libur tidak dihitung).
    -- normal_credit = kredit yang paling banyak dipakai hari itu, jadi bila studio memang setengah hari (mis. Sabtu
    -- 0,5) karyawan yang ikut setengah hari tidak dianggap bolos.
    SELECT attendance_date AS day, week_start,
           MODE() WITHIN GROUP (ORDER BY work_day_credit) AS normal_credit
      FROM period_rows
     WHERE work_day_credit > 0 AND EXTRACT(ISODOW FROM attendance_date) <> 7
     GROUP BY attendance_date, week_start
  ), absences AS (
    SELECT x.employee_id, w.week_start, COUNT(*) AS absent_days
      FROM (SELECT DISTINCT employee_id FROM period_rows) x
      CROSS JOIN workdays w
      LEFT JOIN period_rows r ON r.employee_id = x.employee_id AND r.attendance_date = w.day
     -- Tidak masuk penuh: tidak ada absensi, izin (kredit 0), atau masuk lebih sedikit dari jam kerja studio hari itu.
     WHERE r.id IS NULL OR r.work_day_credit < w.normal_credit
     GROUP BY x.employee_id, w.week_start
  ), premi_weeks AS (
    SELECT r.employee_id, r.week_start,
           COUNT(*) FILTER (WHERE r.craft_bonus_eligible AND r.work_day_credit > 0) AS bonus_days,
           BOOL_OR(r.late_minutes > $3) AS late,
           COALESCE(MAX(b.absent_days), 0) AS absent_days
      FROM period_rows r
      LEFT JOIN absences b ON b.employee_id = r.employee_id AND b.week_start = r.week_start
     GROUP BY r.employee_id, r.week_start
  ), premi AS (
    SELECT employee_id,
           SUM(CASE WHEN NOT late AND absent_days = 0 THEN bonus_days ELSE 0 END) AS paid_days,
           JSONB_AGG(JSONB_BUILD_OBJECT(
             'week_start', GREATEST(week_start, $1::date)::text, 'week_end', LEAST(week_start + 6, $2::date)::text,
             'bonus_days', bonus_days, 'late', late, 'absent_days', absent_days,
             'paid_days', CASE WHEN NOT late AND absent_days = 0 THEN bonus_days ELSE 0 END
           ) ORDER BY week_start) AS weeks
      FROM premi_weeks GROUP BY employee_id
  ), attendance AS (
    SELECT e.id AS employee_id, e.employee_code, e.employment_type,
           'harian' AS payroll_type, SUM(a.work_day_credit)::text AS days_worked, 0 AS qc_passed_units,
           ROUND(SUM(a.work_day_credit) * e.daily_rate)::text AS base_pay,
           SUM(a.overtime_hours)::text AS overtime_hours,
           SUM(a.late_minutes)::bigint AS late_minutes,
           COALESCE(p.paid_days, 0)::bigint AS craft_bonus_days,
           -- Lembur = jam × tarif per jam; potongan telat = menit × (tarif per jam ÷ 60);
           -- premi = hari premi dari minggu (Sabtu–Jumat) yang bersih × premi per hari.
           ROUND(SUM(a.overtime_hours) * e.hourly_rate)::text AS overtime_pay,
           ROUND(SUM(a.late_minutes) * e.hourly_rate / 60.0)::text AS late_deduction,
           (COALESCE(p.paid_days, 0) * e.craft_bonus_rate)::text AS craft_bonus_pay,
           CASE
             WHEN e.employment_type <> 'harian' THEN 'Jenis pekerja pada absensi perlu diperiksa.'
             WHEN e.daily_rate <= 0 AND SUM(a.work_day_credit) > 0 THEN 'Tarif harian belum diisi.'
             WHEN e.hourly_rate <= 0 AND BOOL_OR(a.overtime_hours > 0 OR a.late_minutes > 0)
               THEN 'Tarif lembur per jam belum diisi (dipakai untuk lembur dan potongan telat).'
           END AS blocked_reason,
           JSONB_BUILD_OBJECT('daily_rate', e.daily_rate, 'hourly_rate', e.hourly_rate,
             'craft_bonus_rate', e.craft_bonus_rate, 'late_tolerance_minutes', $3::int,
             'premi_weeks', COALESCE(p.weeks, '[]'::jsonb),
             'attendance_ids', JSONB_AGG(a.id ORDER BY a.attendance_date, a.id)) AS source_details
      FROM daily_attendances a JOIN employees e ON e.id = a.employee_id
      LEFT JOIN premi p ON p.employee_id = e.id
     WHERE a.attendance_date BETWEEN $1 AND $2
     GROUP BY e.id, p.paid_days, p.weeks
    HAVING SUM(a.work_day_credit) > 0 OR BOOL_OR(a.overtime_hours > 0 OR a.late_minutes > 0 OR a.craft_bonus_eligible)
  ), passed_units AS (
    -- Batch lama: lolos QC × perajin batch.
    SELECT b.employee_id, b.product_id, q.passed_qty, q.id, q.operation_date
      FROM production_qc_events q JOIN production_qc_records b ON b.id = q.batch_id
     WHERE q.event_type = 'inspection' AND q.passed_qty > 0 AND q.operation_date BETWEEN $1 AND $2
    UNION ALL
    -- Batch per proses: lolos Cetak/Prodo/Cat per perajin (tarif borongan produk yang sama untuk tiap proses).
    SELECT s.employee_id, b.product_id, s.passed_qty, s.id, s.operation_date
      FROM production_stage_events s JOIN production_qc_records b ON b.id = s.batch_id
     WHERE s.event_type = 'inspection' AND s.passed_qty > 0 AND s.stage IN ('cetak', 'prodo', 'cat')
       AND s.operation_date BETWEEN $1 AND $2
  ), inspections AS (
    SELECT u.employee_id, p.sku_code, p.piecework_rate, SUM(u.passed_qty) AS quantity,
           JSONB_AGG(u.id ORDER BY u.operation_date, u.id) AS event_ids
      FROM passed_units u JOIN products p ON p.id = u.product_id
     GROUP BY u.employee_id, p.id
  ), piecework AS (
    SELECT q.employee_id, e.employee_code, e.employment_type, 'borongan' AS payroll_type,
           '0' AS days_worked, SUM(q.quantity)::bigint AS qc_passed_units,
           SUM(q.quantity::numeric * q.piecework_rate)::text AS base_pay,
           '0' AS overtime_hours, 0::bigint AS late_minutes, 0::bigint AS craft_bonus_days,
           '0' AS overtime_pay, '0' AS late_deduction, '0' AS craft_bonus_pay,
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
  SELECT NULL, NULL, NULL, NULL, '0', 0, '0', '0', 0, 0, '0', '0', '0',
         'Ada batch QC lama tanpa rincian inspeksi pada periode ini. Periksa riwayat batch sebelum membuat rekap.',
         NULL
   WHERE EXISTS (
     SELECT 1 FROM production_qc_records b
      WHERE NOT b.uses_stages AND COALESCE((b.qc_at AT TIME ZONE 'Asia/Jakarta')::date, b.production_date) BETWEEN $1 AND $2
        AND b.passed_qty > COALESCE((SELECT SUM(q.passed_qty) FROM production_qc_events q
                                    WHERE q.batch_id = b.id AND q.event_type = 'inspection'), 0)
   )`;

async function calculateSlips(client, period) {
  const { rows } = await client.query(payrollInputsSql,
    [period.start_date, period.end_date, CRAFT_BONUS_LATE_TOLERANCE_MINUTES]);
  if (!rows.length) throw new ApiError(422, 'PAYROLL_INPUT_INCOMPLETE', 'Periode ini belum memiliki absensi atau unit yang lolos QC.');
  const blocked = rows.find((row) => row.blocked_reason);
  if (blocked) {
    const worker = blocked.employee_code ? ` (${blocked.employee_code})` : '';
    throw new ApiError(422, 'PAYROLL_INPUT_INCOMPLETE', blocked.blocked_reason + worker);
  }

  const slips = rows.map((row) => {
    const amounts = {
      base_pay: Number(row.base_pay),
      overtime_pay: Number(row.overtime_pay),
      craft_bonus_pay: Number(row.craft_bonus_pay),
      late_deduction: Number(row.late_deduction),
    };
    const grossPay = amounts.base_pay + amounts.overtime_pay + amounts.craft_bonus_pay;
    return {
      ...row, ...amounts, late_minutes: Number(row.late_minutes), craft_bonus_days: Number(row.craft_bonus_days),
      gross_pay: grossPay, net_pay: grossPay - amounts.late_deduction,
    };
  });
  const negative = slips.find((slip) => slip.net_pay < 0);
  if (negative) {
    throw new ApiError(422, 'PAYROLL_INPUT_INCOMPLETE',
      `Potongan telat melebihi gaji kotor (${negative.employee_code}). Periksa menit telat pada absensi.`);
  }
  const total = slips.reduce((amount, slip) => amount + slip.net_pay, 0);
  if (total <= 0) throw new ApiError(422, 'PAYROLL_INPUT_INCOMPLETE', 'Total gaji pada periode ini masih nol.');
  if (!Number.isSafeInteger(total) || slips.some((slip) =>
    Number(slip.days_worked) > 999.99 || Number(slip.overtime_hours) > 9999.99
    || slip.late_minutes > 2147483647 || slip.craft_bonus_days > 2147483647 || slip.qc_passed_units > 2147483647)) {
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
    // Bon (kasbon) diisi manual di slip, jadi gaji bersih hasil hitung = net_pay tersimpan + bon.
    return !fresh || item.net_pay + item.cash_advance_deduction !== fresh.net_pay || Number(item.days_worked) !== Number(fresh.days_worked)
      || item.qc_passed_units !== fresh.qc_passed_units || item.payroll_type !== fresh.payroll_type
      || JSON.stringify(item.source_details) !== JSON.stringify(fresh.source_details);
  })) {
    throw new ApiError(409, 'REQUEST_CONFLICT', 'Data sumber slip berubah. Hitung ulang draf sebelum mencatat pembayaran.');
  }
}

async function writeSlips(client, id, slips) {
  await client.query(
    `INSERT INTO payroll_items (payroll_period_id, employee_id, payroll_type, days_worked, overtime_hours, late_minutes,
                                craft_bonus_days, qc_passed_units, base_pay, overtime_pay, craft_bonus_pay, gross_pay,
                                late_deduction, net_pay, source_details)
     SELECT $1, employee_id, payroll_type, days_worked, overtime_hours, late_minutes, craft_bonus_days, qc_passed_units,
            base_pay, overtime_pay, craft_bonus_pay, gross_pay, late_deduction, net_pay, source_details
       FROM JSONB_TO_RECORDSET($2::jsonb) AS slip(
         employee_id uuid, payroll_type text, days_worked numeric, overtime_hours numeric, late_minutes integer,
         craft_bonus_days integer, qc_passed_units integer, base_pay bigint, overtime_pay bigint, craft_bonus_pay bigint,
         gross_pay bigint, late_deduction bigint, net_pay bigint, source_details jsonb
       )`, [id, JSON.stringify(slips)],
  );
}

// Bon yang sudah diisi tetap terbawa saat draf dihitung ulang.
async function reapplyCashAdvances(client, id, slips, advances) {
  if (!advances.length) return;
  const netByEmployee = new Map(slips.map((slip) => [slip.employee_id, slip.net_pay]));
  for (const advance of advances) {
    const net = netByEmployee.get(advance.employee_id);
    if (net === undefined) {
      throw new ApiError(409, 'REQUEST_CONFLICT',
        `Slip ${advance.employee_code} tidak ada lagi setelah dihitung ulang, padahal ada bon. Kosongkan bonnya dulu.`);
    }
    if (advance.amount > net) {
      throw new ApiError(409, 'REQUEST_CONFLICT',
        `Bon ${advance.employee_code} melebihi gaji bersih hasil hitung ulang. Kurangi bonnya dulu.`);
    }
  }
  await client.query(
    `UPDATE payroll_items i SET cash_advance_deduction = b.amount, net_pay = i.net_pay - b.amount
       FROM JSONB_TO_RECORDSET($2::jsonb) AS b(employee_id uuid, amount bigint)
      WHERE i.payroll_period_id = $1 AND i.employee_id = b.employee_id`,
    [id, JSON.stringify(advances.map(({ employee_id, amount }) => ({ employee_id, amount })))],
  );
}

export async function setCashAdvance(periodId, itemId, amount) {
  return withTransaction(async (client) => {
    await lockPayrollInputs(client);
    const { rows: [period] } = await client.query(
      'SELECT status FROM payroll_periods WHERE id = $1 AND deleted_at IS NULL FOR UPDATE', [periodId],
    );
    if (!period) throw new ApiError(404, 'NOT_FOUND', 'Periode payroll tidak ditemukan.');
    if (period.status !== 'draft') {
      throw new ApiError(409, 'INVALID_STATUS_TRANSITION', 'Bon hanya bisa diubah selama payroll masih draf.');
    }
    const { rows: [item] } = await client.query(
      `SELECT id, gross_pay - late_deduction - prodo_deduction - other_deduction AS max_amount
         FROM payroll_items WHERE id = $1 AND payroll_period_id = $2 FOR UPDATE`, [itemId, periodId],
    );
    if (!item) throw new ApiError(404, 'NOT_FOUND', 'Slip tidak ditemukan pada periode ini.');
    if (amount > item.max_amount) {
      throw new ApiError(422, 'VALIDATION_ERROR', 'Bon melebihi gaji setelah potongan lain.', [{ field: 'amount' }]);
    }
    const { rows: [updated] } = await client.query(
      `UPDATE payroll_items SET cash_advance_deduction = $2, net_pay = $3 WHERE id = $1
       RETURNING id, cash_advance_deduction, net_pay`, [itemId, amount, item.max_amount - amount],
    );
    return updated;
  });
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
        EXISTS(SELECT 1 FROM payroll_periods WHERE deleted_at IS NULL AND start_date <= $2::date AND end_date >= $1::date) AS overlapping`,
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
      `SELECT ${periodFields} FROM payroll_periods WHERE id = $1 AND deleted_at IS NULL FOR UPDATE`, [id],
    );
    if (!period) throw new ApiError(404, 'NOT_FOUND', 'Periode payroll tidak ditemukan.');
    const { rows: [summary] } = await client.query(
      `SELECT BOOL_AND(source_details IS NOT NULL) AS generated FROM payroll_items WHERE payroll_period_id = $1`, [id],
    );
    if (period.status !== 'draft' || !summary.generated) {
      throw new ApiError(409, 'INVALID_STATUS_TRANSITION', 'Hitung ulang hanya tersedia untuk draf yang dibuat dari absensi dan inspeksi QC.');
    }
    const slips = await calculateSlips(client, period);
    const { rows: advances } = await client.query(
      `SELECT i.employee_id, i.cash_advance_deduction AS amount, e.employee_code
         FROM payroll_items i JOIN employees e ON e.id = i.employee_id
        WHERE i.payroll_period_id = $1 AND i.cash_advance_deduction > 0`, [id],
    );
    await client.query('DELETE FROM payroll_items WHERE payroll_period_id = $1', [id]);
    await writeSlips(client, id, slips);
    await reapplyCashAdvances(client, id, slips, advances);
    return period;
  });
}
