import { query } from '../../db.js';
import { invoiceHasReceivableSql, invoicePaymentTotalsJoin, invoiceOutstandingSql, jakartaTodaySql } from '../invoices/invoiceBalances.js';

// Dataset untuk dasbor Data Science (repo MaltaJaya-DS). Nama kolom mengikuti kamus data DS
// (sample_data/*.csv), jadi halaman Streamlit bisa memakai data sistem tanpa diubah.
// Semua angka dihitung langsung dari tabel transaksi, sama seperti /analytics.

const MONTHS = 12;
const monthStartSql = `DATE_TRUNC('month', ${jakartaTodaySql}::timestamp)::date`;
const rangeStartSql = `(${monthStartSql} - INTERVAL '${MONTHS - 1} months')::date`;
// Kategori & jenis dalam huruf besar seperti sheet Excel (PATUNG, SALIB, PATUNG MARIA, ...).
// Kategori buatan pengguna ('kat_...') ditampilkan dengan labelnya, bukan kodenya.
const kategoriLabelSql = (p) => `COALESCE((SELECT c.label FROM product_categories c WHERE c.code = ${p}.main_category), ${p}.main_category)`;
const kategoriSql = (p) => `UPPER(${kategoriLabelSql(p)})`;
const subKategoriSql = (p) => `UPPER(COALESCE(NULLIF(BTRIM(${p}.sub_category), ''), ${kategoriLabelSql(p)}))`;

const DATASETS = {
  // Pertanyaan bisnis 1: satu baris per toko yang pernah punya tagihan tempo.
  piutang: `
    WITH open_tempo AS (
      SELECT i.customer_id, i.invoice_date, i.due_date
        FROM sales_invoices i ${invoicePaymentTotalsJoin}
       WHERE i.status = 'confirmed' AND ${invoiceHasReceivableSql} AND ${invoiceOutstandingSql} > 0
    ), aging AS (
      SELECT customer_id, MIN(invoice_date) AS oldest_invoice, MIN(due_date) AS next_due,
             GREATEST(0, ${jakartaTodaySql} - MIN(due_date))::int AS late
        FROM open_tempo GROUP BY customer_id
    ), latest_run AS (
      SELECT id FROM ai_risk_runs ORDER BY created_at DESC LIMIT 1
    )
    SELECT v.customer_code AS toko_id, v.customer_name AS nama_toko, v.city AS kota,
           a.oldest_invoice::text AS tanggal_nota, a.next_due::text AS jatuh_tempo,
           v.total_debit AS total_tagihan, v.total_credit AS total_bayar,
           GREATEST(v.current_balance, 0)::bigint AS sisa_piutang,
           COALESCE(a.late, 0) AS hari_lewat_tempo,
           CASE WHEN v.current_balance <= 0 THEN 'Lunas'
                WHEN COALESCE(a.late, 0) > 0 THEN 'Menunggak'
                ELSE 'Tempo Berjalan' END AS status_piutang,
           p.risk_score::float8 AS skor_risiko_ai, INITCAP(p.risk_label) AS kategori_risiko
      FROM v_customer_receivable_balances v
      LEFT JOIN aging a ON a.customer_id = v.customer_id
      LEFT JOIN ai_risk_predictions p ON p.customer_id = v.customer_id AND p.run_id = (SELECT id FROM latest_run)
     WHERE v.total_debit > 0
     ORDER BY sisa_piutang DESC, nama_toko`,

  // Pertanyaan bisnis 2: unit masuk dari QC vs unit keluar lewat nota, per bulan & jenis produk.
  mutasi_stok: `
    WITH masuk AS (
      SELECT TO_CHAR((m.created_at AT TIME ZONE 'Asia/Jakarta')::date, 'YYYY-MM') AS bulan, m.product_id,
             SUM(m.qty_change) AS qty
        FROM stock_movements m
       WHERE m.movement_type = 'qc_in' AND (m.created_at AT TIME ZONE 'Asia/Jakarta')::date >= ${rangeStartSql}
       GROUP BY 1, 2
    ), keluar AS (
      SELECT TO_CHAR(i.invoice_date, 'YYYY-MM') AS bulan, ii.product_id, SUM(ii.qty) AS qty, SUM(ii.line_total) AS nilai
        FROM invoice_items ii
        JOIN sales_invoices i ON i.id = ii.invoice_id AND i.status = 'confirmed'
       WHERE i.invoice_date >= ${rangeStartSql}
       GROUP BY 1, 2
    ), x AS (
      SELECT COALESCE(a.bulan, b.bulan) AS bulan, COALESCE(a.product_id, b.product_id) AS product_id,
             COALESCE(a.qty, 0) AS masuk, COALESCE(b.qty, 0) AS keluar, COALESCE(b.nilai, 0) AS nilai
        FROM masuk a FULL JOIN keluar b ON a.bulan = b.bulan AND a.product_id = b.product_id
    )
    SELECT x.bulan, ${kategoriSql('p')} AS kategori, ${subKategoriSql('p')} AS sub_kategori,
           SUM(x.masuk)::int AS stok_masuk_qc, SUM(x.keluar)::int AS stok_keluar_nota,
           (SUM(x.masuk) - SUM(x.keluar))::int AS net_mutasi, SUM(x.nilai)::bigint AS estimasi_nilai_penjualan
      FROM x JOIN products p ON p.id = x.product_id
     GROUP BY 1, 2, 3
     ORDER BY 1, 2, 3`,

  // Pertanyaan bisnis 3: kas 12 bulan terakhir; saldo akhir dihitung dari seluruh riwayat kas.
  kas_bulanan: `
    WITH months AS (
      SELECT GENERATE_SERIES(${rangeStartSql}, ${monthStartSql}, INTERVAL '1 month')::date AS m
    ), opening AS (
      SELECT COALESCE(SUM(CASE direction WHEN 'in' THEN amount ELSE -amount END), 0)::bigint AS saldo
        FROM cash_transactions WHERE transaction_date < ${rangeStartSql}
    ), per AS (
      SELECT DATE_TRUNC('month', transaction_date)::date AS m,
             COALESCE(SUM(amount) FILTER (WHERE direction = 'in'), 0)::bigint AS masuk,
             COALESCE(SUM(amount) FILTER (WHERE direction = 'out'), 0)::bigint AS keluar
        FROM cash_transactions
       WHERE transaction_date >= ${rangeStartSql} AND transaction_date <= ${jakartaTodaySql}
       GROUP BY 1
    )
    SELECT TO_CHAR(months.m, 'YYYY-MM') AS bulan,
           COALESCE(per.masuk, 0)::bigint AS pemasukan, COALESCE(per.keluar, 0)::bigint AS pengeluaran,
           (COALESCE(per.masuk, 0) - COALESCE(per.keluar, 0))::bigint AS arus_kas_bersih,
           (opening.saldo + SUM(COALESCE(per.masuk, 0) - COALESCE(per.keluar, 0)) OVER (ORDER BY months.m))::bigint AS saldo_akhir
      FROM months LEFT JOIN per ON per.m = months.m CROSS JOIN opening
     ORDER BY months.m`,

  // Katalog aktif. Kode TMP-* diperlakukan sebagai kode sementara seperti di hasil wrangling.
  master_produk: `
    SELECT p.id::text AS product_uid, p.sku_code AS kode, p.sku_code AS kode_raw,
           CASE WHEN p.sku_code LIKE 'TMP-%' THEN 'TEMP_MISSING' ELSE 'ORIGINAL' END AS kode_source,
           CASE WHEN p.sku_code LIKE 'TMP-%' THEN 'TEMP_MISSING' ELSE '' END AS kode_issue, '' AS kode_usulan,
           ${kategoriSql('p')} AS kategori, ${subKategoriSql('p')} AS sub_kategori,
           UPPER(p.name) AS nama_barang, p.name AS nama_barang_raw,
           REPLACE(SUBSTRING(p.size_label FROM '[0-9]+(?:[.,][0-9]+)?'), ',', '.')::float8 AS ukuran_cm,
           p.selling_price AS harga_jual, p.current_stock AS stok,
           'VALID' AS status_data, '' AS spelling_fixes, 'SISTEM' AS source_sheet, NULL::int AS source_row
      FROM products p
     WHERE p.is_active AND p.deleted_at IS NULL
     ORDER BY kategori, sub_kategori, kode`,

  // Slip gaji periode terakhir yang sudah final/dibayar (bila belum ada, periode terbaru).
  payroll: `
    WITH period AS (
      SELECT id, period_name FROM payroll_periods WHERE deleted_at IS NULL
       ORDER BY (status <> 'draft') DESC, end_date DESC, created_at DESC LIMIT 1
    )
    SELECT pp.period_name AS periode, 'SISTEM' AS blok_payroll, UPPER(pi.payroll_type) AS tipe_gaji,
           e.full_name AS nama_karyawan, e.full_name AS nama_raw,
           e.daily_rate AS tarif_harian_atau_borongan, e.hourly_rate AS tarif_lembur_perjam,
           e.craft_bonus_rate AS tarif_premi_kerajinan,
           pi.days_worked::float8 AS hari_masuk, pi.overtime_hours::float8 AS jam_lembur,
           pi.craft_bonus_days AS hari_kerajinan, pi.gross_pay AS jumlah_kotor,
           pi.cash_advance_deduction AS pot_bon, (pi.other_deduction + pi.prodo_deduction)::bigint AS pot_lain,
           pi.late_deduction AS pot_telat, pi.net_pay AS total_terima, pi.net_pay AS total_terima_bulat
      FROM payroll_items pi
      JOIN period pp ON pp.id = pi.payroll_period_id
      JOIN employees e ON e.id = pi.employee_id
     ORDER BY tipe_gaji, nama_karyawan`,
};

export const DS_DATASET_KEYS = Object.freeze(Object.keys(DATASETS));

export async function getDsDataset(key) {
  const { rows } = await query(DATASETS[key]);
  return rows;
}
