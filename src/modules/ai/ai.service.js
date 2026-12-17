import { query, withTransaction } from '../../db.js';
import { ApiError } from '../../utils/http.js';
import { invoiceHasReceivableSql, invoiceReceivableSql, jakartaTodaySql } from '../invoices/invoiceBalances.js';
import { aiClient } from './ai.client.js';

// Skor risiko keterlambatan piutang (FastAPI /ai/v1/risk-predict) dan ringkasan naratif.
// Fitur dihitung dari buku piutang & nota tempo; ke layanan AI hanya dikirim angka + kode anonim.

const today = jakartaTodaySql;

// Satu baris per toko yang pernah punya nota tempo (confirmed).
const FEATURE_SQL = `WITH tempo AS (
    SELECT i.customer_id, i.invoice_date, i.due_date,
           GREATEST(0, ${invoiceReceivableSql} - COALESCE(paid.amount, 0))::bigint AS outstanding,
           paid.last_date
      FROM sales_invoices i
      LEFT JOIN LATERAL (
        SELECT SUM(credit) AS amount, MAX(entry_date) AS last_date
          FROM receivable_entries WHERE invoice_id = i.id AND entry_type = 'pembayaran'
      ) paid ON TRUE
     WHERE i.status = 'confirmed' AND ${invoiceHasReceivableSql} AND i.customer_id IS NOT NULL
  ), per_customer AS (
    SELECT customer_id,
           COUNT(*) FILTER (WHERE outstanding > 0)::int AS open_bon_count,
           COALESCE(SUM(outstanding), 0)::bigint AS open_outstanding,
           COALESCE(SUM(outstanding) FILTER (WHERE outstanding > 0 AND due_date < ${today}), 0)::bigint AS overdue_outstanding,
           COALESCE(MAX(${today} - due_date) FILTER (WHERE outstanding > 0 AND due_date < ${today}), 0)::int AS oldest_overdue_days,
           AVG(last_date - invoice_date) FILTER (WHERE outstanding = 0 AND last_date IS NOT NULL)::float AS avg_days_to_pay,
           AVG(last_date - due_date) FILTER (WHERE outstanding = 0 AND last_date IS NOT NULL AND due_date IS NOT NULL)::float AS avg_days_late,
           MIN(invoice_date) FILTER (WHERE outstanding > 0) AS oldest_open_date
      FROM tempo GROUP BY customer_id
  ), ledger AS (
    SELECT customer_id,
           COALESCE(SUM(debit - credit), 0)::bigint AS balance,
           COALESCE(SUM(debit) FILTER (WHERE entry_date >= (${today} - INTERVAL '6 months')::date), 0)::bigint AS debit_6m,
           COALESCE(SUM(credit) FILTER (WHERE entry_date >= (${today} - INTERVAL '6 months')::date), 0)::bigint AS credit_6m,
           MAX(entry_date) FILTER (WHERE entry_type = 'pembayaran') AS last_payment_date
      FROM receivable_entries GROUP BY customer_id
  )
  SELECT c.id, c.customer_code, c.name, c.city, c.default_term_days,
         p.open_bon_count, p.open_outstanding, p.overdue_outstanding, p.oldest_overdue_days,
         p.avg_days_to_pay, p.avg_days_late,
         COALESCE(l.balance, 0) AS balance, COALESCE(l.debit_6m, 0) AS debit_6m, COALESCE(l.credit_6m, 0) AS credit_6m,
         (${today} - l.last_payment_date)::int AS days_since_last_payment,
         (${today} - p.oldest_open_date)::int AS days_since_oldest_open
    FROM per_customer p
    JOIN customers c ON c.id = p.customer_id
    LEFT JOIN ledger l ON l.customer_id = c.id
   ORDER BY c.name, c.id`;

const round = (n, d = 4) => (n == null ? null : Math.round(n * 10 ** d) / 10 ** d);
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/** 8 fitur kontrak T02 (app/config.py RECEIVABLE_FEATURE_COLUMNS di repo AI). */
export function toModelFeatures(r) {
  return {
    default_term_days: clamp(Math.round(r.default_term_days || 60), 1, 365),
    current_balance: Math.max(0, r.balance),
    total_debit_6m: r.debit_6m,
    total_credit_6m: r.credit_6m,
    // Mitra tanpa tagihan 6 bulan / tanpa nota lunas -> null, ditangani pipeline model.
    payment_ratio: r.debit_6m > 0 ? round(r.credit_6m / r.debit_6m) : null,
    avg_days_to_pay: r.avg_days_to_pay == null ? null : round(Math.max(0, r.avg_days_to_pay), 1),
    open_bon_count: r.open_bon_count,
    // Belum pernah bayar: hitung sejak nota terbuka tertua.
    days_since_last_payment: Math.max(0, r.days_since_last_payment ?? r.days_since_oldest_open ?? 0),
  };
}

function toDisplayMetrics(r) {
  return {
    avg_days_late: r.avg_days_late == null ? 0 : Math.round(r.avg_days_late),
    oldest_overdue_days: r.oldest_overdue_days,
    overdue_ratio: r.open_outstanding > 0 ? round(r.overdue_outstanding / r.open_outstanding, 2) : 0,
    open_invoice_count: r.open_bon_count,
    outstanding: r.open_outstanding,
  };
}

/** Jalankan fn untuk setiap item dengan paralelisme terbatas, urutan hasil dipertahankan. */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const RUN_SELECT = `SELECT r.id, r.run_number, r.model_name, r.model_version, r.customer_count, r.created_at,
       u.full_name AS requested_by_name
  FROM ai_risk_runs r JOIN users u ON u.id = r.requested_by`;

async function attachResults(runs, db = { query }) {
  if (runs.length === 0) return [];
  const { rows } = await db.query(
    `SELECT p.run_id, p.customer_id, c.customer_code, c.name AS customer_name, c.city,
            p.risk_score::float AS risk_score, p.risk_label, p.predicted_late,
            p.top_factors_json AS top_factors, p.display_metrics_json AS metrics, p.input_features_json AS features
       FROM ai_risk_predictions p JOIN customers c ON c.id = p.customer_id
      WHERE p.run_id = ANY($1::uuid[])
      ORDER BY p.risk_score DESC, c.name`,
    [runs.map((r) => r.id)],
  );
  return runs.map((run) => ({ ...run, results: rows.filter((p) => p.run_id === run.id).map(({ run_id: _ignored, ...p }) => p) }));
}

export async function createRiskRun(userId) {
  const { rows: customers } = await query(FEATURE_SQL);
  if (customers.length === 0) {
    throw new ApiError(422, 'NO_TEMPO_CUSTOMERS', 'Belum ada toko dengan nota tempo untuk dinilai.');
  }

  // Panggil model dulu (di luar transaksi DB); kode anonim berdasarkan urutan, bukan kode/nama toko.
  const scored = await mapLimit(customers, 5, async (c, i) => {
    const features = toModelFeatures(c);
    const prediction = await aiClient.riskPredict(`CUST-ANON-${String(i + 1).padStart(3, '0')}`, features);
    return { customer: c, features, prediction };
  });
  const { model_name: modelName, model_version: modelVersion } = scored[0].prediction;

  const runId = await withTransaction(async (client) => {
    const { rows: [{ serial }] } = await client.query("SELECT nextval('ai_risk_run_number_seq') AS serial");
    const { rows: [run] } = await client.query(
      `INSERT INTO ai_risk_runs (run_number, model_name, model_version, customer_count, requested_by)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [`RR-${String(serial).padStart(4, '0')}`, modelName, modelVersion, scored.length, userId],
    );
    for (const { customer, features, prediction } of scored) {
      await client.query(
        `INSERT INTO ai_risk_predictions (run_id, customer_id, model_name, model_version, input_features_json,
           risk_score, risk_label, predicted_late, top_factors_json, display_metrics_json, is_synthetic_data, requested_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, FALSE, $11)`,
        [run.id, customer.id, prediction.model_name, prediction.model_version, JSON.stringify(features),
          prediction.risk_score, prediction.risk_label, prediction.predicted_late,
          JSON.stringify(prediction.top_factors ?? []), JSON.stringify(toDisplayMetrics(customer)), userId],
      );
    }
    return run.id;
  });

  const { rows } = await query(`${RUN_SELECT} WHERE r.id = $1`, [runId]);
  return (await attachResults(rows))[0];
}

export async function listRiskRuns({ limit }) {
  const { rows } = await query(`${RUN_SELECT} ORDER BY r.created_at DESC, r.run_number DESC LIMIT $1`, [limit]);
  return attachResults(rows);
}

const rupiah = (n) => new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(n);

/** Narasi dari angka agregat saja (tanpa nama toko). Dipakai sampai ada endpoint LLM di layanan AI. */
function buildSummary(context) {
  const { total_customers: n, groups, total_outstanding: total, high_share_pct: share, high_avg_days_late: lateHigh } = context;
  const high = groups.tinggi;
  return [
    `Dari ${n} toko dengan riwayat penjualan tempo, ${high.count} toko masuk kategori risiko tinggi, ${groups.sedang.count} sedang, dan ${groups.rendah.count} rendah menurut model ${context.model}. Total sisa piutang yang dinilai sebesar ${rupiah(total)}.`,
    high.count
      ? `Toko berisiko tinggi menanggung ${rupiah(high.outstanding)} atau sekitar ${share}% dari sisa piutang. Rata-rata keterlambatan bayar di kelompok ini ${lateHigh} hari setelah jatuh tempo.`
      : 'Tidak ada toko yang masuk kategori risiko tinggi pada perhitungan ini.',
    high.count
      ? 'Saran: dahulukan penagihan ke kelompok risiko tinggi (lihat urutan di tabel), lalu kirim pengingat ke kelompok sedang sebelum jatuh tempo berikutnya. Pertimbangkan pembatasan penjualan tempo baru untuk toko yang masih memiliki nota lewat jatuh tempo lebih dari 30 hari.'
      : 'Saran: pertahankan pola penagihan saat ini dan pantau toko kategori sedang menjelang jatuh tempo.',
  ].join('\n\n');
}

const SUMMARY_SELECT = `SELECT s.id, s.run_id, s.provider, s.summary_text, s.is_fallback, s.created_at, u.full_name AS requested_by_name
  FROM ai_narrative_summaries s JOIN users u ON u.id = s.requested_by`;

export async function createSummary(runId, userId) {
  const { rows: [run] } = await query(`${RUN_SELECT} WHERE r.id = $1`, [runId]);
  if (!run) throw new ApiError(404, 'NOT_FOUND', 'Hasil skor risiko tidak ditemukan. Hitung skor terlebih dahulu.');
  const [{ results }] = await attachResults([run]);

  const group = (label) => {
    const items = results.filter((r) => r.risk_label === label);
    return { count: items.length, outstanding: items.reduce((s, r) => s + (r.metrics.outstanding ?? 0), 0) };
  };
  const groups = { tinggi: group('tinggi'), sedang: group('sedang'), rendah: group('rendah') };
  const total = results.reduce((s, r) => s + (r.metrics.outstanding ?? 0), 0);
  const highItems = results.filter((r) => r.risk_label === 'tinggi');
  const context = {
    model: `${run.model_name} v${run.model_version}`,
    total_customers: results.length,
    total_outstanding: total,
    groups,
    high_share_pct: total ? Math.round((groups.tinggi.outstanding / total) * 100) : 0,
    high_avg_days_late: highItems.length
      ? Math.round(highItems.reduce((s, r) => s + (r.metrics.avg_days_late ?? 0), 0) / highItems.length)
      : 0,
  };

  // Ringkasan generatif dari Gemini lewat layanan AI; bila gagal (kunci belum diatur, kuota habis,
  // layanan mati), pakai ringkasan templat agar fitur tetap jalan dan ditandai sebagai cadangan.
  let summary;
  try {
    const res = await aiClient.narrativeSummary(context);
    summary = { provider: `${res.provider}:${res.model}`, text: res.summary_text, isFallback: false };
  } catch (err) {
    console.warn('[ai] ringkasan Gemini gagal, memakai templat:', err.message);
    summary = { provider: 'templat-backend', text: buildSummary(context), isFallback: true };
  }

  const { rows: [row] } = await query(
    `INSERT INTO ai_narrative_summaries (run_id, summary_scope, provider, prompt_context_json, summary_text, is_fallback, requested_by)
     VALUES ($1, 'overall_receivables', $2, $3, $4, $5, $6) RETURNING id`,
    [runId, summary.provider, JSON.stringify(context), summary.text, summary.isFallback, userId],
  );
  const { rows } = await query(`${SUMMARY_SELECT} WHERE s.id = $1`, [row.id]);
  return rows[0];
}

export async function listSummaries({ limit }) {
  const { rows } = await query(`${SUMMARY_SELECT} WHERE s.run_id IS NOT NULL ORDER BY s.created_at DESC LIMIT $1`, [limit]);
  return rows;
}

export async function getAiHealth() {
  try {
    return { reachable: true, ...(await aiClient.health()) };
  } catch (err) {
    if (err instanceof ApiError) return { reachable: false, status: 'down', message: err.message };
    throw err;
  }
}

export const analyzeCatalog = (payload) => aiClient.catalogAnalyze(payload);
