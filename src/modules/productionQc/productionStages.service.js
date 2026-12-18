// QC per proses (permintaan PIC). Setiap batch diperiksa di 5 proses: Cetak, Prodo, Cat (borongan — per perajin,
// boleh lebih dari satu) lalu Rias dan Plastik (harian — cukup total). Proses berurutan: unit hanya bisa diperiksa di
// suatu proses setelah lolos proses sebelumnya (Cetak → Prodo → Cat → Rias → Plastik).
//
// Per proses:  lolos      = Σ lolos pemeriksaan
//              perbaikan  = Σ perbaikan − Σ selesai diperbaiki   (sedang di menu Produksi > Perbaikan)
//              kurang     = jumlah batch − lolos                  (perbaikan TIDAK mengurangi kekurangan)
//              batas      = jumlah batch (Cetak) atau lolos proses sebelumnya
//              bisa diperiksa sekarang = batas − lolos − perbaikan
// Batch selesai (pindah ke riwayat QC) bila kelima proses lolos = jumlah batch.
// Unit jadi = lolos terkecil di antara kelima proses (unit baru siap jual setelah lolos SEMUA proses).
// Stok barang jadi bertambah sebanyak unit jadi yang belum pernah dimasukkan ke stok, jadi lolos Plastik saja
// tidak menambah stok selama Cetak/Prodo/Cat/Rias belum lolos.
// Gaji borongan: lolos Cetak/Prodo/Cat per perajin × tarif borongan produk.

import { query, withTransaction } from '../../db.js';
import { ApiError } from '../../utils/http.js';
import { applyMovement } from '../stock/stock.service.js';

export const STAGES = Object.freeze(['cetak', 'prodo', 'cat', 'rias', 'plastik']);
export const BORONGAN_STAGES = Object.freeze(['cetak', 'prodo', 'cat']);
const STAGE_LABEL = { cetak: 'Cetak', prodo: 'Prodo', cat: 'Cat', rias: 'Rias', plastik: 'Plastik' };

const BATCH_SELECT = `SELECT b.id, b.batch_code, b.product_id, b.requirement_id, b.production_date::text AS production_date,
         b.produced_qty, b.uses_stages, b.completed_at, b.qc_at,
         p.sku_code AS product_sku, p.name AS product_name, p.size_label AS product_size, rq.requirement_code
    FROM production_qc_records b JOIN products p ON p.id = b.product_id
    LEFT JOIN production_requirements rq ON rq.id = b.requirement_id`;

/** Total per proses untuk satu batch: { cetak: { passed, rework }, ... }. */
async function stageTotals(db, batchId) {
  const { rows } = await db.query(
    `SELECT stage, COALESCE(SUM(passed_qty), 0)::int AS passed,
            (COALESCE(SUM(rework_qty), 0) - COALESCE(SUM(repaired_qty), 0))::int AS rework
       FROM production_stage_events WHERE batch_id = $1 GROUP BY stage`, [batchId],
  );
  const totals = Object.fromEntries(STAGES.map((s) => [s, { passed: 0, rework: 0 }]));
  for (const r of rows) totals[r.stage] = { passed: r.passed, rework: r.rework };
  return totals;
}

/** Batas unit proses ke-i: jumlah batch untuk proses pertama, selebihnya lolos proses sebelumnya. */
const stageLimit = (target, passedOf, i) => (i === 0 ? target : Math.min(target, passedOf(STAGES[i - 1])));

function summarize(target, totals) {
  return STAGES.map((stage, i) => {
    const { passed, rework } = totals[stage];
    const limit = stageLimit(target, (s) => totals[s].passed, i);
    return {
      stage, label: STAGE_LABEL[stage], borongan: BORONGAN_STAGES.includes(stage), target,
      previous_stage: i === 0 ? null : STAGES[i - 1], limit_qty: limit,
      passed_qty: passed, rework_qty: rework, remaining_qty: target - passed,
      available_qty: Math.max(0, limit - passed - rework),
    };
  });
}

async function lockStageBatch(client, batchId) {
  const { rows: [batch] } = await client.query(`${BATCH_SELECT} WHERE b.id = $1 AND b.deleted_at IS NULL FOR UPDATE OF b`, [batchId]);
  if (!batch) throw new ApiError(404, 'NOT_FOUND', 'Batch produksi tidak ditemukan.');
  if (!batch.uses_stages) {
    throw new ApiError(409, 'LEGACY_BATCH', 'Batch ini memakai alur QC lama (tanpa proses). Periksa lewat form QC lama.');
  }
  return batch;
}

/** Unit yang sudah lolos kelima proses (siap jual). */
const finishedQty = (totals) => Math.min(...STAGES.map((s) => totals[s].passed));

/**
 * Masukkan ke stok unit jadi yang belum pernah masuk. Jumlah yang sudah masuk dihitung dari mutasi stok batch ini,
 * sehingga aman dipanggil berulang. Tidak pernah mengurangi stok (unit yang sudah masuk bisa saja sudah terjual).
 */
async function addFinishedToStock(client, batch, totals, eventId, userId) {
  const { rows: [{ added }] } = await client.query(
    `SELECT COALESCE(SUM(m.qty_change), 0)::int AS added
       FROM stock_movements m JOIN production_stage_events e ON e.id = m.reference_id
      WHERE m.reference_type = 'production_qc' AND m.movement_type = 'qc_in' AND e.batch_id = $1`, [batch.id],
  );
  const qty = finishedQty(totals) - added;
  if (qty <= 0) return;
  await applyMovement(client, {
    productId: batch.product_id, type: 'qc_in', qtyChange: qty, reason: `Lolos semua proses QC ${batch.batch_code}`,
    referenceType: 'production_qc', referenceId: eventId, userId,
  });
  await client.query('UPDATE production_qc_records SET stock_added_at = NOW() WHERE id = $1', [batch.id]);
}

/** Simpan ringkasan proses ke baris batch agar daftar, antrean, kebutuhan, dan dasbor tetap konsisten. */
async function syncBatch(client, batch, userId, notes) {
  const totals = await stageTotals(client, batch.id);
  const done = STAGES.every((s) => totals[s].passed >= batch.produced_qty);
  const rework = STAGES.reduce((sum, s) => sum + totals[s].rework, 0);
  let status = 'pending';
  if (done) status = 'passed';
  else if (rework > 0) status = 'rework';
  await client.query(
    `UPDATE production_qc_records
        SET passed_qty = $2, rework_qty = $3, rejected_qty = 0, qc_status = $4,
            completed_at = CASE WHEN $5 THEN COALESCE(completed_at, NOW()) ELSE NULL END,
            qc_by = COALESCE($6, qc_by), qc_at = CASE WHEN $6::uuid IS NULL THEN qc_at ELSE NOW() END,
            qc_notes = COALESCE($7, qc_notes)
      WHERE id = $1`,
    [batch.id, finishedQty(totals), rework, status, done, userId, notes],
  );
  return totals;
}

const EVENT_SELECT = `SELECT e.id, e.request_id, e.event_type, e.stage, e.employee_id, w.full_name AS employee_name,
         e.passed_qty, e.rework_qty, e.repaired_qty, e.operation_date::text AS operation_date, e.notes, e.created_at,
         u.full_name AS actor_name
    FROM production_stage_events e JOIN users u ON u.id = e.actor_id LEFT JOIN employees w ON w.id = e.employee_id`;

/** Detail satu batch: ringkasan 5 proses, rincian per perajin, dan semua kejadian (urut waktu). */
export async function getBatchStages(batchId, db = { query }) {
  const { rows: [batch] } = await db.query(`${BATCH_SELECT} WHERE b.id = $1`, [batchId]);
  if (!batch) throw new ApiError(404, 'NOT_FOUND', 'Batch produksi tidak ditemukan.');
  const [totals, workers, events] = await Promise.all([
    stageTotals(db, batchId),
    db.query(
      `SELECT e.stage, e.employee_id, w.full_name AS employee_name, w.employee_code,
              SUM(e.passed_qty)::int AS passed_qty, SUM(e.rework_qty)::int AS rework_qty
         FROM production_stage_events e JOIN employees w ON w.id = e.employee_id
        WHERE e.batch_id = $1 AND e.event_type = 'inspection'
        GROUP BY e.stage, e.employee_id, w.full_name, w.employee_code ORDER BY w.full_name`, [batchId],
    ),
    db.query(`${EVENT_SELECT} WHERE e.batch_id = $1 ORDER BY e.created_at, e.id`, [batchId]),
  ]);
  const stages = summarize(batch.produced_qty, totals).map((s) => ({
    ...s, workers: workers.rows.filter((w) => w.stage === s.stage).map(({ stage, ...w }) => w),
  }));
  return { batch: { ...batch, completed: Boolean(batch.completed_at) }, stages, events: events.rows };
}

async function replay(client, batchId, requestId) {
  const { rows } = await client.query(
    'SELECT 1 FROM production_stage_events WHERE batch_id = $1 AND request_id = $2 LIMIT 1', [batchId, requestId],
  );
  return rows.length > 0;
}

/**
 * Simpan hasil pemeriksaan QC beberapa proses sekaligus.
 * entries: [{ stage, employee_id?, passed_qty, rework_qty, notes? }] — Cetak/Prodo/Cat wajib perajin, Rias/Plastik tanpa
 * perajin. `notes` per baris (alasan perbaikan); `notes` umum dipakai bila baris tidak punya catatan sendiri.
 */
export function inspectStages(batchId, { request_id, operation_date, notes = null, entries }, userId) {
  return withTransaction(async (client) => {
    const batch = await lockStageBatch(client, batchId);
    // Kirim ulang dengan request_id yang sama (mis. koneksi putus) tidak mencatat dua kali.
    if (await replay(client, batchId, request_id)) return getBatchStages(batchId, client);
    if (batch.completed_at) throw new ApiError(409, 'BATCH_COMPLETED', 'Semua proses batch ini sudah lolos.');

    const rows = entries.filter((e) => e.passed_qty + e.rework_qty > 0);
    if (!rows.length) throw new ApiError(400, 'VALIDATION_ERROR', 'Isi hasil pemeriksaan minimal 1 unit.');

    const employeeIds = [...new Set(rows.filter((e) => e.employee_id).map((e) => e.employee_id))];
    const { rows: artisans } = employeeIds.length
      ? await client.query(
        "SELECT id, full_name, team_group FROM employees WHERE id = ANY($1::uuid[]) AND is_active AND employment_type = 'borongan' FOR SHARE",
        [employeeIds],
      )
      : { rows: [] };
    const artisanById = new Map(artisans.map((a) => [a.id, a]));

    const totals = await stageTotals(client, batchId);
    const requested = Object.fromEntries(STAGES.map((s) => [s, 0]));
    const newPassed = Object.fromEntries(STAGES.map((s) => [s, 0]));
    for (const e of rows) {
      const borongan = BORONGAN_STAGES.includes(e.stage);
      if (borongan && !e.employee_id) {
        throw new ApiError(400, 'VALIDATION_ERROR', `Pilih perajin untuk proses ${STAGE_LABEL[e.stage]}.`, [{ field: 'employee_id', stage: e.stage }]);
      }
      if (!borongan && e.employee_id) {
        throw new ApiError(400, 'VALIDATION_ERROR', `Proses ${STAGE_LABEL[e.stage]} tidak memakai nama perajin.`, [{ field: 'employee_id', stage: e.stage }]);
      }
      const artisan = borongan ? artisanById.get(e.employee_id) : null;
      if (borongan && !artisan) {
        throw new ApiError(404, 'NOT_FOUND', 'Perajin borongan aktif tidak ditemukan.', [{ field: 'employee_id', stage: e.stage }]);
      }
      // Perajin hanya mengerjakan proses bagiannya sendiri (bagian = kolom team_group: Cetak/Prodo/Cat).
      if (borongan && String(artisan.team_group ?? '').trim().toLowerCase() !== e.stage) {
        throw new ApiError(422, 'ARTISAN_WRONG_SECTION',
          `${artisan.full_name} bukan perajin Borongan ${STAGE_LABEL[e.stage]}. Atur bagiannya di Payroll > Karyawan.`,
          [{ field: 'employee_id', stage: e.stage }]);
      }
      requested[e.stage] += e.passed_qty + e.rework_qty;
      newPassed[e.stage] += e.passed_qty;
    }
    // Berurutan: lolos proses sebelumnya (termasuk yang diisi di kiriman ini) menjadi batas proses berikutnya.
    STAGES.forEach((stage, i) => {
      const limit = stageLimit(batch.produced_qty, (s) => totals[s].passed + newPassed[s], i);
      const available = Math.max(0, limit - totals[stage].passed - totals[stage].rework);
      if (requested[stage] > available) {
        const reason = i === 0 ? '' : ` (lolos ${STAGE_LABEL[STAGES[i - 1]]} ${limit})`;
        throw new ApiError(422, 'QC_QTY_EXCEEDS_AVAILABLE',
          `Proses ${STAGE_LABEL[stage]}: yang bisa diperiksa ${available}${reason}, diisi ${requested[stage]}.`,
          [{ stage, available_qty: available, limit_qty: limit, requested_qty: requested[stage] }]);
      }
    });

    const cleanNotes = notes || null;
    let lastEventId = null;
    for (const e of rows) {
      const { rows: [event] } = await client.query(
        `INSERT INTO production_stage_events (batch_id, request_id, event_type, stage, employee_id, passed_qty, rework_qty,
           actor_id, operation_date, notes)
         VALUES ($1, $2, 'inspection', $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [batchId, request_id, e.stage, e.employee_id ?? null, e.passed_qty, e.rework_qty, userId, operation_date,
          e.notes || cleanNotes],
      );
      lastEventId = event.id;
    }
    const totalsAfter = await syncBatch(client, batch, userId, cleanNotes);
    await addFinishedToStock(client, batch, totalsAfter, lastEventId, userId);
    return getBatchStages(batchId, client);
  });
}

/** Unit perbaikan satu proses selesai diperbaiki di Produksi → kembali bisa diperiksa QC. */
export function completeStageRework(batchId, { request_id, operation_date, stage, repaired_qty, notes = null }, userId) {
  return withTransaction(async (client) => {
    const batch = await lockStageBatch(client, batchId);
    if (await replay(client, batchId, request_id)) return getBatchStages(batchId, client);
    const totals = await stageTotals(client, batchId);
    if (repaired_qty > totals[stage].rework) {
      throw new ApiError(422, 'QC_QTY_EXCEEDS_AVAILABLE',
        `Proses ${STAGE_LABEL[stage]}: yang sedang diperbaiki ${totals[stage].rework}, diisi ${repaired_qty}.`,
        [{ stage, available_qty: totals[stage].rework, requested_qty: repaired_qty }]);
    }
    await client.query(
      `INSERT INTO production_stage_events (batch_id, request_id, event_type, stage, repaired_qty, actor_id, operation_date, notes)
       VALUES ($1, $2, 'rework_completed', $3, $4, $5, $6, $7)`,
      [batchId, request_id, stage, repaired_qty, userId, operation_date, notes || null],
    );
    await syncBatch(client, batch, null, null);
    return getBatchStages(batchId, client);
  });
}

/** Daftar unit yang sedang diperbaiki per proses (menu Produksi > Perbaikan). */
export async function listStageRework() {
  const { rows } = await query(
    `SELECT b.id AS batch_id, b.batch_code, b.produced_qty, p.sku_code AS product_sku, p.name AS product_name,
            p.size_label AS product_size, rq.requirement_code, e.stage,
            (SUM(e.rework_qty) - SUM(e.repaired_qty))::int AS rework_qty,
            MAX(e.created_at) FILTER (WHERE e.event_type = 'inspection' AND e.rework_qty > 0) AS last_rework_at,
            (ARRAY_AGG(e.notes ORDER BY e.created_at DESC) FILTER (WHERE e.event_type = 'inspection' AND e.rework_qty > 0 AND e.notes IS NOT NULL))[1] AS last_note
       FROM production_stage_events e
       JOIN production_qc_records b ON b.id = e.batch_id JOIN products p ON p.id = b.product_id
       LEFT JOIN production_requirements rq ON rq.id = b.requirement_id
      GROUP BY b.id, p.id, rq.requirement_code, e.stage
     HAVING SUM(e.rework_qty) - SUM(e.repaired_qty) > 0
      ORDER BY last_rework_at, b.batch_code, ARRAY_POSITION($1::text[], e.stage)`, [STAGES],
  );
  return rows.map((r) => ({ ...r, stage_label: STAGE_LABEL[r.stage] }));
}

/** Riwayat QC: batch yang kelima prosesnya sudah lolos, filter tanggal selesai (zona Asia/Jakarta). */
export async function listCompletedStageBatches({ from, to, page, limit }) {
  const where = `WHERE b.uses_stages AND b.completed_at IS NOT NULL
    AND ($1::date IS NULL OR (b.completed_at AT TIME ZONE 'Asia/Jakarta')::date >= $1)
    AND ($2::date IS NULL OR (b.completed_at AT TIME ZONE 'Asia/Jakarta')::date <= $2)`;
  const filter = [from ?? null, to ?? null];
  const [data, count] = await Promise.all([
    query(
      `${BATCH_SELECT.replace('SELECT b.id,', `SELECT
         (SELECT COUNT(DISTINCT e.employee_id)::int FROM production_stage_events e WHERE e.batch_id = b.id) AS artisan_count,
         (SELECT COALESCE(SUM(e.rework_qty), 0)::int FROM production_stage_events e WHERE e.batch_id = b.id) AS total_rework_qty,
         b.id,`)}
       ${where} ORDER BY b.completed_at DESC, b.id DESC LIMIT $3 OFFSET $4`,
      [...filter, limit, (page - 1) * limit],
    ),
    query(`SELECT COUNT(*)::int AS total FROM production_qc_records b ${where}`, filter),
  ]);
  return { items: data.rows, total: count.rows[0].total };
}
