import { createHash } from 'node:crypto';
import { withTransaction } from '../../db.js';
import { ApiError } from '../../utils/http.js';
import { invoiceOutstandingSql, invoicePaymentTotalsJoin, jakartaTodaySql } from '../invoices/invoiceBalances.js';

export async function recordInvoicePayment(input, userId) {
  const { request_id, invoice_id, entry_date, amount, payment_method } = input;
  const note = input.description || null;
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([invoice_id, entry_date, amount, payment_method, note]))
    .digest('hex');

  return withTransaction(async (client) => {
    // ID yang sama bisa dikirim untuk nota berbeda. Kunci ID lebih dulu, lalu kunci nota.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ['receivable-payment:' + request_id]);
    const { rows: [existing] } = await client.query(
      `SELECT r.id, r.customer_id, r.invoice_id, r.entry_date::text, r.credit AS amount, r.payment_method,
              r.description, r.created_by, r.request_fingerprint, c.id AS cash_transaction_id
         FROM receivable_entries r
         LEFT JOIN cash_transactions c ON c.reference_type = 'receivable'
              AND c.reference_id = r.id AND c.category = 'pelunasan_piutang'
        WHERE r.id = $1`, [request_id],
    );
    if (existing) {
      const { created_by, request_fingerprint, ...payment } = existing;
      if (created_by !== userId || request_fingerprint !== fingerprint || !payment.cash_transaction_id) {
        throw new ApiError(409, 'REQUEST_CONFLICT', 'ID permintaan sudah dipakai untuk pembayaran lain.');
      }
      return { payment, reused: true };
    }

    const { rows: [invoice] } = await client.query(
      `SELECT customer_id, invoice_number, invoice_date::text, status, payment_type, shipping_on_account,
              (${jakartaTodaySql})::text AS today
         FROM sales_invoices WHERE id = $1 FOR UPDATE`, [invoice_id],
    );
    if (!invoice) throw new ApiError(404, 'NOT_FOUND', 'Nota tidak ditemukan.');
    if (invoice.status !== 'confirmed' || !(invoice.payment_type === 'tempo' || invoice.shipping_on_account) || !invoice.customer_id) {
      throw new ApiError(409, 'INVALID_STATUS_TRANSITION', 'Pembayaran hanya untuk nota tempo atau ongkir nota yang masuk piutang.');
    }
    if (entry_date < invoice.invoice_date || entry_date > invoice.today) {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Tanggal pembayaran harus antara tanggal nota dan hari ini.',
        [{ field: 'entry_date', message: 'Tanggal pembayaran di luar rentang yang diizinkan.' }]);
    }

    // Baca saldo sesudah lock nota diperoleh agar pembayaran paralel terlihat sebelum validasi.
    const { rows: [{ outstanding }] } = await client.query(
      `SELECT (${invoiceOutstandingSql})::bigint AS outstanding
         FROM sales_invoices i ${invoicePaymentTotalsJoin} WHERE i.id = $1`, [invoice_id],
    );
    if (amount > outstanding) {
      throw new ApiError(422, 'PAYMENT_EXCEEDS_OUTSTANDING', 'Jumlah pembayaran melebihi sisa tagihan nota.',
        [{ field: 'amount', message: `Sisa tagihan Rp${outstanding.toLocaleString('id-ID')}.`, outstanding }]);
    }

    const description = note ? `Pembayaran ${invoice.invoice_number} · ${note}` : `Pembayaran ${invoice.invoice_number}`;
    await client.query(
      `INSERT INTO receivable_entries
         (id, customer_id, invoice_id, entry_date, entry_type, description, credit, payment_method, created_by, request_fingerprint)
       VALUES ($1, $2, $3, $4, 'pembayaran', $5, $6, $7, $8, $9)`,
      [request_id, invoice.customer_id, invoice_id, entry_date, description, amount, payment_method, userId, fingerprint],
    );
    const { rows: [cash] } = await client.query(
      `INSERT INTO cash_transactions (transaction_date, direction, category, description, amount, reference_type, reference_id, created_by)
       VALUES ($1, 'in', 'pelunasan_piutang', $2, $3, 'receivable', $4, $5) RETURNING id`,
      [entry_date, description, amount, request_id, userId],
    );
    const payment = {
      id: request_id,
      customer_id: invoice.customer_id,
      invoice_id,
      entry_date,
      amount,
      payment_method,
      description,
      cash_transaction_id: cash.id,
    };
    return { payment, reused: false };
  });
}
