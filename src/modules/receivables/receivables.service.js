import { query, withTransaction } from '../../db.js';
import { ApiError } from '../../utils/http.js';
import { invoiceHasReceivableSql, invoiceOutstandingSql, invoiceReceivableSql, invoicePaymentTotalsJoin, jakartaTodaySql } from '../invoices/invoiceBalances.js';

const CUSTOMER_COLUMNS = 'c.id, c.customer_code, c.name, c.city, c.phone, c.default_term_days';
const CUSTOMER_SCOPE = `FROM customers c
  WHERE c.deleted_at IS NULL AND (c.is_active OR EXISTS (SELECT 1 FROM receivable_entries r WHERE r.customer_id = c.id))`;

const OPEN_TEMPO_PROJECTION = `SELECT i.id, i.invoice_number, i.customer_id, i.invoice_date, i.due_date,
    i.total_amount, i.payment_type, (${invoiceReceivableSql})::bigint AS receivable_amount,
    (${invoiceOutstandingSql})::bigint AS outstanding
  FROM sales_invoices i ${invoicePaymentTotalsJoin}
  WHERE i.status = 'confirmed' AND ${invoiceHasReceivableSql}
    AND ${invoiceOutstandingSql} > 0`;

const AGING_COLUMNS = `COUNT(*)::int AS open_invoice_count,
  COALESCE(SUM(outstanding) FILTER (WHERE due_date < ${jakartaTodaySql}), 0)::bigint AS overdue_balance,
  MIN(due_date)::text AS next_due_date,
  GREATEST(0, ${jakartaTodaySql} - MIN(due_date)) AS max_days_overdue`;

export async function listCustomerBalances({ page, limit }) {
  const [data, count] = await Promise.all([
    query(`WITH selected AS (
             SELECT ${CUSTOMER_COLUMNS} ${CUSTOMER_SCOPE}
             ORDER BY c.name, c.id LIMIT $1 OFFSET $2
           ), open_tempo AS (
             ${OPEN_TEMPO_PROJECTION} AND i.customer_id IN (SELECT id FROM selected)
           ), aging AS (
             SELECT customer_id, ${AGING_COLUMNS} FROM open_tempo GROUP BY customer_id
           )
           SELECT row_to_json(s) AS customer, v.current_balance,
                  COALESCE(a.open_invoice_count, 0) AS open_invoice_count,
                  COALESCE(a.overdue_balance, 0) AS overdue_balance,
                  a.next_due_date, COALESCE(a.max_days_overdue, 0) AS max_days_overdue
             FROM selected s
             JOIN v_customer_receivable_balances v ON v.customer_id = s.id
             LEFT JOIN aging a ON a.customer_id = s.id
            ORDER BY s.name, s.id`,
      [limit, (page - 1) * limit]),
    query(`SELECT COUNT(*) AS total ${CUSTOMER_SCOPE}`),
  ]);
  return { items: data.rows, total: count.rows[0].total };
}

export async function getCustomerLedger(customerId) {
  return withTransaction(async (client) => {
    // Saldo, entri ledger, dan daftar nota harus membaca snapshot yang sama saat ada nota baru.
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const { rows: [customer] } = await client.query(
      `SELECT ${CUSTOMER_COLUMNS} FROM customers c WHERE c.id = $1`, [customerId],
    );
    if (!customer) throw new ApiError(404, 'NOT_FOUND', 'Pelanggan tidak ditemukan.');

    const { rows: [summary] } = await client.query(
      `WITH open_tempo AS (${OPEN_TEMPO_PROJECTION} AND i.customer_id = $1), aging AS (
         SELECT ${AGING_COLUMNS} FROM open_tempo
       )
       SELECT v.current_balance, v.total_debit, v.total_credit, a.*
         FROM v_customer_receivable_balances v CROSS JOIN aging a WHERE v.customer_id = $1`,
      [customerId],
    );
    const { rows: entries } = await client.query(
      `SELECT r.id, r.invoice_id, i.invoice_number, r.entry_date::text, r.due_date::text, r.entry_type,
              r.description, r.debit, r.credit,
              SUM(r.debit - r.credit) OVER (
                ORDER BY r.entry_date, r.created_at, r.id ROWS UNBOUNDED PRECEDING
              )::bigint AS running_balance
         FROM receivable_entries r LEFT JOIN sales_invoices i ON i.id = r.invoice_id
        WHERE r.customer_id = $1
        ORDER BY r.entry_date, r.created_at, r.id`,
      [customerId],
    );
    const { rows: openInvoices } = await client.query(
      `WITH open_tempo AS (${OPEN_TEMPO_PROJECTION} AND i.customer_id = $1)
       SELECT id, invoice_number, invoice_date::text, due_date::text, total_amount, payment_type, receivable_amount, outstanding,
              CASE WHEN due_date < ${jakartaTodaySql} THEN 'jatuh_tempo' ELSE 'belum_lunas' END AS payment_status
         FROM open_tempo ORDER BY due_date, invoice_date, id`,
      [customerId],
    );
    return { customer, summary, entries, open_invoices: openInvoices };
  });
}
