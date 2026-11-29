import { query, withTransaction } from '../../db.js';
import { ApiError } from '../../utils/http.js';

const today = "(NOW() AT TIME ZONE 'Asia/Jakarta')::date";
const automatic = `(reference_id IS NOT NULL OR COALESCE(reference_type, 'manual') <> 'manual'
  OR category IN ('penjualan_tunai', 'pelunasan_piutang', 'gaji_payroll'))`;
const fields = `id, transaction_date::text, direction, category, description, amount,
  reference_type, reference_id, ${automatic} AS is_automatic`;

export async function getCashMonths() {
  const { rows } = await query(
    `WITH bounds AS (
       SELECT DATE_TRUNC('month', COALESCE(MIN(transaction_date), ${today})::timestamp) AS first_month,
              DATE_TRUNC('month', ${today}::timestamp) AS current_month
         FROM cash_transactions WHERE transaction_date <= ${today}
     )
     SELECT TO_CHAR(m.start_date, 'YYYY-MM') AS month
       FROM bounds, LATERAL GENERATE_SERIES(first_month, current_month, INTERVAL '1 month') AS m(start_date)
      ORDER BY m.start_date DESC`,
  );
  return rows.map(({ month }) => month);
}

export async function getCashReport(month) {
  return withTransaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { rows: [opening] } = await client.query(
      `SELECT COALESCE(SUM(CASE direction WHEN 'in' THEN amount ELSE -amount END), 0)::bigint AS balance
         FROM cash_transactions WHERE transaction_date < $1::date`, [month + '-01'],
    );
    const { rows } = await client.query(
      `SELECT ${fields} FROM cash_transactions
        WHERE transaction_date >= $1::date AND transaction_date < $1::date + INTERVAL '1 month'
        ORDER BY transaction_date, created_at, id`, [month + '-01'],
    );
    let totalIn = 0;
    let totalOut = 0;
    const transactions = rows.map((entry) => {
      if (entry.direction === 'in') totalIn += entry.amount;
      else totalOut += entry.amount;
      return { ...entry, running_balance: opening.balance + totalIn - totalOut };
    });
    return {
      month,
      opening_balance: opening.balance,
      total_in: totalIn,
      total_out: totalOut,
      closing_balance: opening.balance + totalIn - totalOut,
      transactions,
    };
  });
}

export async function createManualCash(input, userId) {
  const { request_id, transaction_date, direction, category, description, amount } = input;
  return withTransaction(async (client) => {
    const { rows: [created] } = await client.query(
      `INSERT INTO cash_transactions (id, transaction_date, direction, category, description, amount, reference_type, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, 'manual', $7) ON CONFLICT (id) DO NOTHING RETURNING ${fields}`,
      [request_id, transaction_date, direction, category, description, amount, userId],
    );
    if (created) return { entry: created, reused: false };

    const { rows: [existing] } = await client.query(
      `SELECT ${fields}, created_by FROM cash_transactions WHERE id = $1`, [request_id],
    );
    if (!existing || existing.created_by !== userId || existing.is_automatic
      || existing.transaction_date !== transaction_date || existing.direction !== direction
      || existing.category !== category || existing.description !== description || existing.amount !== amount) {
      throw new ApiError(409, 'REQUEST_CONFLICT', 'ID permintaan sudah dipakai untuk transaksi lain.');
    }
    const { created_by: _createdBy, ...entry } = existing;
    return { entry, reused: true };
  });
}

export async function deleteManualCash(id) {
  const { rowCount } = await query(
    `DELETE FROM cash_transactions WHERE id = $1 AND NOT ${automatic}`, [id],
  );
  if (rowCount) return { id };
  const { rowCount: existing } = await query('SELECT id FROM cash_transactions WHERE id = $1', [id]);
  if (existing) throw new ApiError(409, 'INVALID_STATUS_TRANSITION', 'Transaksi otomatis hanya dapat dikoreksi dari modul asalnya.');
  throw new ApiError(404, 'NOT_FOUND', 'Transaksi kas tidak ditemukan.');
}
