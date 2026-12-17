import { randomUUID } from 'node:crypto';
import { query, withTransaction } from '../../db.js';
import { ApiError } from '../../utils/http.js';

const today = "(NOW() AT TIME ZONE 'Asia/Jakarta')::date";
const automatic = `(reference_id IS NOT NULL OR COALESCE(reference_type, 'manual') <> 'manual'
  OR category IN ('penjualan_tunai', 'pelunasan_piutang', 'gaji_payroll'))`;
const fields = `id, transaction_date::text, direction, category, description, amount,
  reference_type, reference_id, ${automatic} AS is_automatic,
  (SELECT c.label FROM cash_categories c WHERE c.code = cash_transactions.category) AS category_label`;

/** Kategori bawaan yang boleh dipilih untuk transaksi manual, per arah. */
const BUILT_IN = {
  in: [['lainnya', 'Pemasukan lain']],
  out: [['paket_cod', 'Paket COD'], ['operasional', 'Operasional'], ['lainnya', 'Pengeluaran lain']],
};

/** Daftar kategori manual: bawaan + buatan pengguna, dikelompokkan per arah. */
export async function listCashCategories() {
  const { rows } = await query(
    `SELECT c.code, c.direction, c.label,
            EXISTS (SELECT 1 FROM cash_transactions t WHERE t.category = c.code) AS used
       FROM cash_categories c ORDER BY c.label`,
  );
  const group = (direction) => [
    ...BUILT_IN[direction].map(([code, label]) => ({ code, label, custom: false })),
    ...rows.filter((r) => r.direction === direction).map(({ code, label, used }) => ({ code, label, custom: true, used })),
  ];
  return { in: group('in'), out: group('out') };
}

export async function createCashCategory({ direction, label }, userId) {
  const clean = label.trim().replace(/\s+/g, ' ');
  const lower = clean.toLowerCase();
  if (BUILT_IN[direction].some(([, l]) => l.toLowerCase() === lower)) {
    throw new ApiError(409, 'DUPLICATE_CATEGORY', `Kategori "${clean}" sudah ada.`, [{ field: 'label' }]);
  }
  const code = 'kat_' + randomUUID().replace(/-/g, '').slice(0, 12);
  try {
    const { rows: [row] } = await query(
      `INSERT INTO cash_categories (code, direction, label, created_by) VALUES ($1, $2, $3, $4)
       RETURNING code, direction, label`,
      [code, direction, clean, userId],
    );
    return { ...row, custom: true, used: false };
  } catch (err) {
    if (err.code !== '23505') throw err;
    throw new ApiError(409, 'DUPLICATE_CATEGORY', `Kategori "${clean}" sudah ada.`, [{ field: 'label' }]);
  }
}

/** Hapus kategori buatan pengguna; ditolak bila sudah dipakai transaksi supaya laporan lama tetap berlabel. */
export async function deleteCashCategory(code) {
  const { rows: [row] } = await query('SELECT code FROM cash_categories WHERE code = $1', [code]);
  if (!row) throw new ApiError(404, 'NOT_FOUND', 'Kategori tidak ditemukan.');
  const { rowCount } = await query(
    `DELETE FROM cash_categories c WHERE c.code = $1
        AND NOT EXISTS (SELECT 1 FROM cash_transactions t WHERE t.category = c.code)`, [code],
  );
  if (!rowCount) throw new ApiError(409, 'CATEGORY_IN_USE', 'Kategori sudah dipakai transaksi kas sehingga tidak bisa dihapus.');
  return { code };
}

/** Kategori transaksi manual harus bawaan untuk arah itu, atau kategori buatan dengan arah yang sama. */
async function assertCategory(client, direction, category) {
  if (BUILT_IN[direction].some(([code]) => code === category)) return;
  const { rows } = await client.query(
    'SELECT 1 FROM cash_categories WHERE code = $1 AND direction = $2', [category, direction],
  );
  if (!rows[0]) throw new ApiError(400, 'VALIDATION_ERROR', 'Kategori tidak dikenal untuk jenis transaksi ini.', [{ field: 'category' }]);
}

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

/**
 * Laporan kas untuk rentang tanggal. `from`/`to` (YYYY-MM-DD) boleh kosong = tanpa batas.
 * Saldo awal = semua transaksi sebelum `from`; saldo berjalan dihitung urut tanggal.
 */
export async function getCashReport({ from = null, to = null } = {}) {
  return withTransaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { rows: [opening] } = await client.query(
      `SELECT COALESCE(SUM(CASE direction WHEN 'in' THEN amount ELSE -amount END), 0)::bigint AS balance
         FROM cash_transactions WHERE $1::date IS NOT NULL AND transaction_date < $1::date`, [from],
    );
    const { rows } = await client.query(
      `SELECT ${fields},
              CASE reference_type
                WHEN 'invoice' THEN reference_id
                WHEN 'receivable' THEN (SELECT r.invoice_id FROM receivable_entries r WHERE r.id = cash_transactions.reference_id)
              END AS source_invoice_id
         FROM cash_transactions
        WHERE ($1::date IS NULL OR transaction_date >= $1::date)
          AND ($2::date IS NULL OR transaction_date <= $2::date)
        ORDER BY transaction_date, created_at, id`, [from, to],
    );
    let totalIn = 0;
    let totalOut = 0;
    const transactions = rows.map((entry) => {
      if (entry.direction === 'in') totalIn += entry.amount;
      else totalOut += entry.amount;
      return { ...entry, running_balance: opening.balance + totalIn - totalOut };
    });
    return {
      from,
      to,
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
    await assertCategory(client, direction, category);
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

export async function updateManualCash(id, input) {
  const { transaction_date, direction, category, description, amount } = input;
  await assertCategory({ query }, direction, category);
  const { rows: [updated] } = await query(
    `UPDATE cash_transactions
        SET transaction_date = $2, direction = $3, category = $4, description = $5, amount = $6
      WHERE id = $1 AND NOT ${automatic}
      RETURNING ${fields}`,
    [id, transaction_date, direction, category, description, amount],
  );
  if (updated) return updated;
  const { rowCount: existing } = await query('SELECT id FROM cash_transactions WHERE id = $1', [id]);
  if (existing) throw new ApiError(409, 'INVALID_STATUS_TRANSITION', 'Transaksi otomatis hanya dapat dikoreksi dari modul asalnya.');
  throw new ApiError(404, 'NOT_FOUND', 'Transaksi kas tidak ditemukan.');
}
