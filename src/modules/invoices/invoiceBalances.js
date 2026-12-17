// Proyeksi saldo nota yang dipakai daftar nota dan buku piutang.
export const invoicePaymentTotalsJoin = `LEFT JOIN LATERAL (
  SELECT SUM(credit) AS amount FROM receivable_entries WHERE invoice_id = i.id AND entry_type = 'pembayaran'
) paid ON TRUE`;

// Nota yang punya tagihan di piutang: nota tempo, atau nota tunai yang ongkirnya ditagihkan ke piutang toko.
export const invoiceHasReceivableSql = "(i.payment_type = 'tempo' OR i.shipping_on_account)";

// Jumlah yang ditagihkan lewat piutang: seluruh nota (tempo) atau hanya ongkirnya (tunai).
export const invoiceReceivableSql = `(CASE WHEN i.payment_type = 'tempo' THEN i.total_amount
  WHEN i.shipping_on_account THEN i.shipping_cost ELSE 0 END)`;

export const invoiceOutstandingSql = `GREATEST(0, ${invoiceReceivableSql} - COALESCE(paid.amount, 0))`;
export const jakartaTodaySql = "(NOW() AT TIME ZONE 'Asia/Jakarta')::date";
