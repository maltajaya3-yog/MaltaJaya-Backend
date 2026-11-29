// Proyeksi saldo nota yang dipakai daftar nota dan buku piutang.
export const invoicePaymentTotalsJoin = `LEFT JOIN LATERAL (
  SELECT SUM(credit) AS amount FROM receivable_entries WHERE invoice_id = i.id AND entry_type = 'pembayaran'
) paid ON TRUE`;

export const invoiceOutstandingSql = 'GREATEST(0, i.total_amount - COALESCE(paid.amount, 0))';
export const jakartaTodaySql = "(NOW() AT TIME ZONE 'Asia/Jakarta')::date";
