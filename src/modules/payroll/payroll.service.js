import { query, withTransaction } from '../../db.js';
import { ApiError } from '../../utils/http.js';
import { verifyGeneratedInputs } from './payrollDrafts.service.js';
import { lockPayrollInputs } from './payrollLock.js';

const jakartaToday = "(NOW() AT TIME ZONE 'Asia/Jakarta')::date";
const periodFields = 'id, period_name, start_date::text, end_date::text, status';
const cashFields = 'id, transaction_date::text, amount';

export async function listPayrollPeriods() {
  const { rows } = await query(
    `SELECT p.id, p.period_name, p.start_date::text, p.end_date::text, p.status,
            COUNT(i.id)::int AS worker_count, COALESCE(SUM(i.net_pay), 0)::bigint AS net_total
       FROM payroll_periods p LEFT JOIN payroll_items i ON i.payroll_period_id = p.id
      WHERE p.deleted_at IS NULL
      GROUP BY p.id ORDER BY p.end_date DESC, p.start_date DESC, p.id`,
  );
  return rows.map((row) => ({ ...row, net_total: Number(row.net_total) }));
}

async function readPeriod(client, id, lock = false) {
  const { rows: [period] } = await client.query(
    `SELECT ${periodFields}, (${jakartaToday})::text AS today
       FROM payroll_periods WHERE id = $1 AND deleted_at IS NULL ${lock ? 'FOR UPDATE' : ''}`, [id],
  );
  if (!period) throw new ApiError(404, 'NOT_FOUND', 'Periode payroll tidak ditemukan.');
  return period;
}

async function readSlips(client, id, lock = false) {
  const { rows } = await client.query(
    `SELECT i.id, i.employee_id, i.payroll_type, i.net_pay, i.days_worked::text, i.qc_passed_units, i.source_details,
            i.base_pay, i.overtime_hours::text, i.overtime_pay, i.late_minutes, i.late_deduction, i.craft_bonus_days,
            i.craft_bonus_pay, i.gross_pay, i.cash_advance_deduction, e.employee_code, e.full_name, e.team_group
       FROM payroll_items i JOIN employees e ON e.id = i.employee_id
      WHERE i.payroll_period_id = $1 ORDER BY e.full_name, e.id ${lock ? 'FOR UPDATE OF i' : ''}`, [id],
  );
  return rows;
}

async function readCash(client, id) {
  const { rows } = await client.query(
    `SELECT ${cashFields} FROM cash_transactions
      WHERE reference_type = 'payroll' AND reference_id = $1 AND category = 'gaji_payroll' AND direction = 'out'
      ORDER BY created_at, id`, [id],
  );
  return rows;
}

function reviewPayroll(period, items) {
  const total = items.reduce((amount, item) => amount + item.net_pay, 0);
  let paymentBlockedReason = null;
  if (period.status === 'paid') paymentBlockedReason = 'Pembayaran periode ini sudah tercatat.';
  else if (period.end_date >= period.today) paymentBlockedReason = 'Pembayaran dapat dicatat setelah periode berakhir.';
  else if (!items.length) paymentBlockedReason = 'Belum ada slip gaji tersimpan untuk periode ini.';
  else if (items.some((item) => item.net_pay < 0) || !Number.isSafeInteger(total) || total <= 0) {
    paymentBlockedReason = 'Periksa nominal bersih pada slip sebelum mencatat pembayaran.';
  }
  return { net_total: total, payment_blocked_reason: paymentBlockedReason };
}

export async function getPayrollPeriod(id) {
  return withTransaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { today, ...period } = await readPeriod(client, id);
    const items = await readSlips(client, id);
    const [cashTransaction] = await readCash(client, id);
    return { ...period, items, can_recalculate: period.status === 'draft' && items.length > 0
      && items.every((item) => item.source_details !== null), ...reviewPayroll({ ...period, today }, items), cash_transaction: cashTransaction ?? null };
  });
}

export async function recordPayrollPayment(id, expectedTotal, userId) {
  return withTransaction(async (client) => {
    await lockPayrollInputs(client);
    // Kunci periode sebelum membaca bukti kas dan slip agar retry mengikuti hasil pembayaran pertama.
    const period = await readPeriod(client, id, true);
    const cashEntries = await readCash(client, id);
    if (period.status === 'paid' && cashEntries.length === 1) {
      if (cashEntries[0].amount !== expectedTotal) {
        throw new ApiError(409, 'REQUEST_CONFLICT', 'Nominal berbeda dari pembayaran yang sudah tercatat.');
      }
      return { id, status: 'paid', cash_transaction: cashEntries[0] };
    }
    if (period.status === 'paid' || cashEntries.length) {
      throw new ApiError(409, 'INVALID_STATUS_TRANSITION', 'Status periode dan bukti kas perlu diperiksa.');
    }

    const items = await readSlips(client, id, true);
    const { net_total, payment_blocked_reason } = reviewPayroll(period, items);
    if (payment_blocked_reason) throw new ApiError(409, 'INVALID_STATUS_TRANSITION', payment_blocked_reason);
    if (net_total !== expectedTotal) {
      throw new ApiError(409, 'REQUEST_CONFLICT', 'Total slip berubah. Buka ulang rekap sebelum mencatat pembayaran.');
    }

    await verifyGeneratedInputs(client, period, items);

    const { rows: [cashTransaction] } = await client.query(
      `INSERT INTO cash_transactions (transaction_date, direction, category, description, amount, reference_type, reference_id, created_by)
       VALUES ($1, 'out', 'gaji_payroll', $2, $3, 'payroll', $4, $5) RETURNING ${cashFields}`,
      [period.today, `Gaji payroll · ${period.period_name}`, net_total, id, userId],
    );
    await client.query("UPDATE payroll_periods SET status = 'paid' WHERE id = $1", [id]);
    return { id, status: 'paid', cash_transaction: cashTransaction };
  });
}
