import { query, withTransaction } from '../../db.js';
import { invoiceHasReceivableSql, invoiceOutstandingSql, invoicePaymentTotalsJoin, jakartaTodaySql } from '../invoices/invoiceBalances.js';

// Dasbor Owner & Manajer. Semua angka dihitung langsung dari tabel transaksi (nota, buku piutang,
// kas, produk, produksi), tidak ada tabel ringkasan terpisah yang bisa basi.

// Nota tempo yang masih punya sisa tagihan (sama dengan proyeksi di modul piutang).
const OPEN_TEMPO_SQL = `SELECT i.id, i.customer_id, i.due_date, (${invoiceOutstandingSql})::bigint AS outstanding
  FROM sales_invoices i ${invoicePaymentTotalsJoin}
  WHERE i.status = 'confirmed' AND ${invoiceHasReceivableSql} AND ${invoiceOutstandingSql} > 0`;

const monthStartSql = `DATE_TRUNC('month', ${jakartaTodaySql}::timestamp)::date`;

export async function getSummary({ months, topLimit }) {
  return withTransaction(async (client) => {
    // Semua bagian dasbor membaca snapshot yang sama.
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    // Satu koneksi hanya boleh menjalankan satu query sekaligus, jadi query dijalankan berurutan.
    const runAll = async (tasks) => {
      const results = [];
      for (const [text, params] of tasks) results.push((await client.query(text, params)).rows);
      return results;
    };
    const q = (text, params) => [text, params];

    const [monthRows, sales, cash, topProducts, [aging], [receivables], [cashBalance], [ops]] = await runAll([
      q(`SELECT TO_CHAR(GENERATE_SERIES(${monthStartSql} - ($1::int - 1) * INTERVAL '1 month', ${monthStartSql}, INTERVAL '1 month'), 'YYYY-MM') AS month`, [months]),
      q(`SELECT TO_CHAR(invoice_date, 'YYYY-MM') AS month,
                COALESCE(SUM(total_amount) FILTER (WHERE payment_type = 'tunai'), 0)::bigint AS cash,
                COALESCE(SUM(total_amount) FILTER (WHERE payment_type = 'tempo'), 0)::bigint AS tempo,
                COUNT(*)::int AS invoice_count
           FROM sales_invoices
          WHERE status = 'confirmed' AND invoice_date >= ${monthStartSql} - ($1::int - 1) * INTERVAL '1 month'
          GROUP BY 1`, [months]),
      q(`SELECT TO_CHAR(transaction_date, 'YYYY-MM') AS month,
                COALESCE(SUM(amount) FILTER (WHERE direction = 'in'), 0)::bigint AS cash_in,
                COALESCE(SUM(amount) FILTER (WHERE direction = 'out'), 0)::bigint AS cash_out
           FROM cash_transactions
          WHERE transaction_date >= ${monthStartSql} - ($1::int - 1) * INTERVAL '1 month'
            AND transaction_date <= ${jakartaTodaySql}
          GROUP BY 1`, [months]),
      q(`SELECT ii.product_id, MAX(ii.sku_snapshot) AS sku_code, MAX(ii.product_name_snapshot) AS name,
                MAX(p.size_label) AS size_label, SUM(ii.qty)::int AS qty, SUM(ii.line_total)::bigint AS revenue
           FROM invoice_items ii
           JOIN sales_invoices i ON i.id = ii.invoice_id AND i.status = 'confirmed'
           LEFT JOIN products p ON p.id = ii.product_id
          WHERE i.invoice_date >= ${monthStartSql} - ($1::int - 1) * INTERVAL '1 month'
          GROUP BY ii.product_id
          ORDER BY qty DESC, revenue DESC, sku_code
          LIMIT $2`, [months, topLimit]),
      q(`WITH open_tempo AS (${OPEN_TEMPO_SQL})
         SELECT COALESCE(SUM(outstanding) FILTER (WHERE late <= 0), 0)::bigint AS current,
                COALESCE(SUM(outstanding) FILTER (WHERE late BETWEEN 1 AND 30), 0)::bigint AS d1_30,
                COALESCE(SUM(outstanding) FILTER (WHERE late BETWEEN 31 AND 60), 0)::bigint AS d31_60,
                COALESCE(SUM(outstanding) FILTER (WHERE late > 60), 0)::bigint AS over_60,
                COALESCE(SUM(outstanding) FILTER (WHERE late > 0), 0)::bigint AS overdue,
                COUNT(DISTINCT customer_id) FILTER (WHERE late > 0)::int AS overdue_customers
           FROM (SELECT o.*, ${jakartaTodaySql} - o.due_date AS late FROM open_tempo o) x`),
      q(`SELECT COALESCE(SUM(GREATEST(current_balance, 0)), 0)::bigint AS total,
                COUNT(*) FILTER (WHERE current_balance > 0)::int AS customers
           FROM v_customer_receivable_balances`),
      q(`SELECT COALESCE(SUM(CASE direction WHEN 'in' THEN amount ELSE -amount END), 0)::bigint AS balance
           FROM cash_transactions WHERE transaction_date <= ${jakartaTodaySql}`),
      q(`SELECT
           (SELECT COUNT(*) FROM products
             WHERE is_active AND deleted_at IS NULL AND current_stock = 0)::int AS out_of_stock_products,
           (SELECT COUNT(*) FROM production_qc_records
             WHERE deleted_at IS NULL AND ((NOT uses_stages AND produced_qty > passed_qty + rework_qty + rejected_qty)
                OR (uses_stages AND completed_at IS NULL)))::int AS qc_pending_batches,
           (SELECT COUNT(*) FROM production_requirements r
             WHERE r.cancelled_at IS NULL
               AND COALESCE((SELECT SUM(passed_qty) FROM production_qc_records b WHERE b.requirement_id = r.id), 0) < r.requested_qty
           )::int AS open_requirements`),
    ]);

    const byMonth = (rows) => new Map(rows.map((r) => [r.month, r]));
    const salesMap = byMonth(sales);
    const cashMap = byMonth(cash);
    const monthList = monthRows.map((r) => r.month);

    const salesSeries = monthList.map((month) => {
      const r = salesMap.get(month);
      return { month, cash: r?.cash ?? 0, tempo: r?.tempo ?? 0, total: (r?.cash ?? 0) + (r?.tempo ?? 0), invoice_count: r?.invoice_count ?? 0 };
    });
    const cashSeries = monthList.map((month) => {
      const r = cashMap.get(month);
      return { month, cash_in: r?.cash_in ?? 0, cash_out: r?.cash_out ?? 0 };
    });
    const thisMonth = salesSeries.at(-1);
    const prevMonth = salesSeries.at(-2) ?? null;

    return {
      months: monthList,
      kpi: {
        sales_this_month: thisMonth.total,
        sales_prev_month: prevMonth?.total ?? null,
        invoices_this_month: thisMonth.invoice_count,
        receivable_total: receivables.total,
        receivable_customers: receivables.customers,
        receivable_overdue: aging.overdue,
        overdue_customers: aging.overdue_customers,
        cash_balance: cashBalance.balance,
        cash_in_this_month: cashSeries.at(-1).cash_in,
        cash_out_this_month: cashSeries.at(-1).cash_out,
      },
      operations: ops,
      sales: salesSeries,
      cash: cashSeries,
      top_products: topProducts,
      aging: { current: aging.current, d1_30: aging.d1_30, d31_60: aging.d31_60, over_60: aging.over_60 },
    };
  });
}

// Toko dengan sisa piutang, diurutkan dari yang paling mendesak ditagih.
export async function listCollectionPriority({ page, limit }) {
  const base = `WITH open_tempo AS (${OPEN_TEMPO_SQL}), aging AS (
      SELECT customer_id, COUNT(*)::int AS open_invoice_count,
             COALESCE(SUM(outstanding) FILTER (WHERE due_date < ${jakartaTodaySql}), 0)::bigint AS overdue_balance,
             MIN(due_date)::text AS next_due_date,
             GREATEST(0, ${jakartaTodaySql} - MIN(due_date))::int AS max_days_overdue
        FROM open_tempo GROUP BY customer_id
    ), ranked AS (
      SELECT v.customer_id AS id, v.customer_code, v.customer_name AS name, v.city, v.current_balance,
             COALESCE(a.open_invoice_count, 0) AS open_invoice_count,
             COALESCE(a.overdue_balance, 0) AS overdue_balance,
             a.next_due_date, COALESCE(a.max_days_overdue, 0) AS max_days_overdue
        FROM v_customer_receivable_balances v
        LEFT JOIN aging a ON a.customer_id = v.customer_id
       WHERE v.current_balance > 0
    )`;
  const [data, count] = await Promise.all([
    query(`${base} SELECT * FROM ranked
            ORDER BY overdue_balance DESC, max_days_overdue DESC, current_balance DESC, name, id
            LIMIT $1 OFFSET $2`, [limit, (page - 1) * limit]),
    query(`${base} SELECT COUNT(*)::int AS total FROM ranked`),
  ]);
  return { items: data.rows, total: count.rows[0].total };
}
