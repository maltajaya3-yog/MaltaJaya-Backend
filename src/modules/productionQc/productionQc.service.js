import { createHash, randomUUID } from 'node:crypto';
import { query, withTransaction } from '../../db.js';
import { ApiError } from '../../utils/http.js';
import { applyMovement, lockProduct } from '../stock/stock.service.js';
import { lockOpenRequirement } from '../productionRequirements/productionRequirements.service.js';
import { STAGES } from './productionStages.service.js';

const BATCH_COLUMNS = `b.id, b.batch_code, b.product_id, b.employee_id, b.requirement_id, b.production_date::text AS production_date,
  b.produced_qty, b.passed_qty, b.rework_qty, b.rejected_qty, b.uses_stages, b.completed_at`;
const BATCH_DETAILS = `p.sku_code AS product_sku, p.name AS product_name, p.size_label AS product_size,
  w.full_name AS employee_name, rq.requirement_code`;
const BATCH_JOINS = `JOIN products p ON p.id = b.product_id LEFT JOIN employees w ON w.id = b.employee_id
  LEFT JOIN production_requirements rq ON rq.id = b.requirement_id`;
const EVENT_COLUMNS = `e.id, e.batch_id, e.request_id, e.event_type, e.actor_id, e.operation_date::text AS operation_date,
  e.passed_qty, e.rework_qty, e.rejected_qty, e.repaired_qty, e.notes, e.created_at`;

// Ringkasan per proses untuk daftar batch (hanya batch per proses): [{ stage, passed, rework }].
const STAGE_TOTALS = `(SELECT COALESCE(JSONB_AGG(JSONB_BUILD_OBJECT('stage', s.stage, 'passed', s.passed, 'rework', s.rework)), '[]')
    FROM (SELECT e.stage, SUM(e.passed_qty)::int AS passed, (SUM(e.rework_qty) - SUM(e.repaired_qty))::int AS rework
            FROM production_stage_events e WHERE e.batch_id = b.id GROUP BY e.stage) s) AS stage_totals`;

function toBatch({ stage_totals: stageTotals, ...batch }) {
  if (batch.uses_stages) {
    // Batch per proses: menunggu QC selama ada proses yang belum lolos penuh dan tidak sedang diperbaiki.
    const totals = Object.fromEntries(STAGES.map((s) => [s, { passed: 0, rework: 0 }]));
    for (const t of stageTotals ?? []) totals[t.stage] = { passed: t.passed, rework: t.rework };
    const stages = STAGES.map((stage) => ({ stage, passed_qty: totals[stage].passed, rework_qty: totals[stage].rework }));
    const pending = stages.reduce((sum, s) => sum + Math.max(0, batch.produced_qty - s.passed_qty - s.rework_qty), 0);
    let status = 'pending';
    if (batch.completed_at) status = 'passed';
    else if (pending === 0 && batch.rework_qty > 0) status = 'rework';
    return { ...batch, stages, pending_qc_qty: pending, qc_status: status };
  }
  const pending = batch.produced_qty - batch.passed_qty - batch.rework_qty - batch.rejected_qty;
  let status = 'rejected';
  if (pending > 0) status = 'pending';
  else if (batch.rework_qty > 0) status = 'rework';
  else if (batch.passed_qty > 0) status = 'passed';
  return { ...batch, pending_qc_qty: pending, qc_status: status };
}

export async function listBatches({ queue, page, limit }) {
  // Batch per proses tetap di antrean QC sampai kelima proses lolos penuh (completed_at terisi).
  // Batch yang diarsipkan (dibatalkan) tidak tampil di daftar maupun antrean QC.
  const where = `WHERE b.deleted_at IS NULL AND ($1::text IS NULL
    OR ($1 = 'pending' AND ((NOT b.uses_stages AND b.produced_qty > b.passed_qty + b.rework_qty + b.rejected_qty)
                            OR (b.uses_stages AND b.completed_at IS NULL)))
    OR ($1 = 'rework' AND b.rework_qty > 0))`;
  const [data, count] = await Promise.all([
    query(`SELECT ${BATCH_COLUMNS}, ${BATCH_DETAILS}, ${STAGE_TOTALS} FROM production_qc_records b ${BATCH_JOINS} ${where}
           ORDER BY b.production_date DESC, b.created_at DESC, b.id DESC LIMIT $2 OFFSET $3`,
    [queue, limit, (page - 1) * limit]),
    query(`SELECT COUNT(*) AS total FROM production_qc_records b ${where}`, [queue]),
  ]);
  return { items: data.rows.map(toBatch), total: count.rows[0].total };
}

// Filter riwayat QC: batch tertentu dan/atau rentang tanggal pemeriksaan (from/to inklusif).
const INSPECTION_WHERE = `WHERE e.event_type = 'inspection' AND ($1::uuid IS NULL OR e.batch_id = $1)
  AND ($2::date IS NULL OR e.operation_date >= $2) AND ($3::date IS NULL OR e.operation_date <= $3)`;

export async function listInspections({ batch_id, from, to, page, limit }) {
  const filter = [batch_id ?? null, from ?? null, to ?? null];
  const [data, summary] = await Promise.all([
    query(`SELECT ${EVENT_COLUMNS}, b.batch_code, ${BATCH_DETAILS}, u.full_name AS inspector_name,
                  b.production_date::text AS production_date, b.produced_qty,
                  b.passed_qty AS batch_passed_qty, b.rework_qty AS batch_rework_qty, b.rejected_qty AS batch_rejected_qty
             FROM production_qc_events e JOIN production_qc_records b ON b.id = e.batch_id
             ${BATCH_JOINS} JOIN users u ON u.id = e.actor_id ${INSPECTION_WHERE}
           ORDER BY e.operation_date DESC, e.created_at DESC, e.id DESC LIMIT $4 OFFSET $5`,
    [...filter, limit, (page - 1) * limit]),
    query(`SELECT COUNT(*)::int AS total, COALESCE(SUM(e.passed_qty), 0)::int AS passed_qty,
                  COALESCE(SUM(e.rework_qty), 0)::int AS rework_qty, COALESCE(SUM(e.rejected_qty), 0)::int AS rejected_qty
             FROM production_qc_events e ${INSPECTION_WHERE}`, filter),
  ]);
  const { total, ...totals } = summary.rows[0];
  return { items: data.rows, total, totals };
}

// Riwayat lengkap satu batch: setiap pemeriksaan QC dan setiap pengembalian unit dari perbaikan.
export async function listBatchEvents(batchId) {
  const { rows: [batch] } = await query(
    `SELECT b.id, b.batch_code, b.production_date::text AS production_date, b.produced_qty,
            b.passed_qty, b.rework_qty, b.rejected_qty, ${BATCH_DETAILS}
       FROM production_qc_records b ${BATCH_JOINS} WHERE b.id = $1`, [batchId],
  );
  if (!batch) throw new ApiError(404, 'NOT_FOUND', 'Batch produksi tidak ditemukan.');
  const { rows: events } = await query(
    `SELECT ${EVENT_COLUMNS}, u.full_name AS actor_name
       FROM production_qc_events e JOIN users u ON u.id = e.actor_id
      WHERE e.batch_id = $1 ORDER BY e.created_at, e.id`, [batchId],
  );
  return { batch: toBatch(batch), events };
}

// Riwayat aktivitas menu Produksi: kebutuhan diajukan/dibatalkan, batch dicatat, hasil QC, perbaikan selesai.
// Disusun dari tabel yang ada (tanpa tabel log terpisah), urut terbaru. Filter tanggal memakai zona Asia/Jakarta.
const ACTIVITY_SQL = `
  WITH activity AS (
    SELECT r.id::text || ':req' AS id, 'pengajuan' AS grp, 'kebutuhan_diajukan' AS kind, r.created_at AS at,
           r.requirement_code AS ref_code, NULL::text AS related_code, r.product_id, r.requested_qty AS qty,
           NULL::int AS passed_qty, NULL::int AS rework_qty, NULL::int AS rejected_qty,
           NULL::text AS employee_name, r.created_by AS actor_id,
           CASE WHEN r.source = 'nota' THEN 'Kekurangan stok nota' ELSE 'Pengajuan manual' END
             || COALESCE(' · ' || r.reference_note, '') AS notes
      FROM production_requirements r
    UNION ALL
    SELECT r.id::text || ':cancel', 'pengajuan', 'kebutuhan_dibatalkan', r.cancelled_at, r.requirement_code, NULL, r.product_id,
           r.requested_qty, NULL, NULL, NULL, NULL, r.cancelled_by, r.cancel_reason
      FROM production_requirements r WHERE r.cancelled_at IS NOT NULL
    UNION ALL
    SELECT b.id::text || ':batch', 'batch', 'batch_dicatat', b.created_at, b.batch_code, rq.requirement_code, b.product_id,
           b.produced_qty, NULL, NULL, NULL, w.full_name, b.recorded_by, NULL
      FROM production_qc_records b
      LEFT JOIN employees w ON w.id = b.employee_id
      LEFT JOIN production_requirements rq ON rq.id = b.requirement_id
    UNION ALL
    SELECT e.id::text, 'batch', CASE e.event_type WHEN 'inspection' THEN 'qc_diperiksa' ELSE 'perbaikan_selesai' END,
           e.created_at, b.batch_code, NULL, b.product_id,
           CASE e.event_type WHEN 'inspection' THEN e.passed_qty + e.rework_qty + e.rejected_qty ELSE e.repaired_qty END,
           CASE e.event_type WHEN 'inspection' THEN e.passed_qty END,
           CASE e.event_type WHEN 'inspection' THEN e.rework_qty END,
           CASE e.event_type WHEN 'inspection' THEN e.rejected_qty END,
           w.full_name, e.actor_id, e.notes
      FROM production_qc_events e
      JOIN production_qc_records b ON b.id = e.batch_id
      LEFT JOIN employees w ON w.id = b.employee_id
    UNION ALL
    -- QC per proses: satu baris per proses/perajin; catatan diawali nama proses.
    SELECT e.id::text, 'batch', CASE e.event_type WHEN 'inspection' THEN 'qc_diperiksa' ELSE 'perbaikan_selesai' END,
           e.created_at, b.batch_code, NULL, b.product_id,
           CASE e.event_type WHEN 'inspection' THEN e.passed_qty + e.rework_qty ELSE e.repaired_qty END,
           CASE e.event_type WHEN 'inspection' THEN e.passed_qty END,
           CASE e.event_type WHEN 'inspection' THEN e.rework_qty END,
           CASE e.event_type WHEN 'inspection' THEN 0 END,
           w.full_name, e.actor_id, INITCAP(e.stage) || COALESCE(' · ' || e.notes, '')
      FROM production_stage_events e
      JOIN production_qc_records b ON b.id = e.batch_id
      LEFT JOIN employees w ON w.id = e.employee_id
  )`;
// 'perbaikan_dikirim' = pemeriksaan QC yang mengirim unit ke perbaikan (rework_qty > 0).
const ACTIVITY_WHERE = `WHERE ($1::text IS NULL OR a.kind = $1 OR ($1 = 'perbaikan_dikirim' AND a.kind = 'qc_diperiksa' AND a.rework_qty > 0))
  AND ($6::text IS NULL OR a.grp = $6)
  AND ($2::date IS NULL OR (a.at AT TIME ZONE 'Asia/Jakarta')::date >= $2)
  AND ($3::date IS NULL OR (a.at AT TIME ZONE 'Asia/Jakarta')::date <= $3)`;

export async function listActivity({ group, kind, from, to, page, limit }) {
  // $4/$5 (limit/offset) hanya dipakai query data; query hitung memakai placeholder kosong agar nomor $6 tetap sama.
  const filter = [kind ?? null, from ?? null, to ?? null];
  const grp = group ?? null;
  const [data, count] = await Promise.all([
    query(`${ACTIVITY_SQL}
      SELECT a.id, a.grp AS "group", a.kind, a.at, a.ref_code, a.related_code, a.qty, a.passed_qty, a.rework_qty, a.rejected_qty,
             a.employee_name, a.notes, p.sku_code AS product_sku, p.name AS product_name, p.size_label AS product_size,
             u.full_name AS actor_name, u.role AS actor_role
        FROM activity a JOIN products p ON p.id = a.product_id LEFT JOIN users u ON u.id = a.actor_id
        ${ACTIVITY_WHERE}
       ORDER BY a.at DESC, a.id DESC LIMIT $4 OFFSET $5`, [...filter, limit, (page - 1) * limit, grp]),
    query(`${ACTIVITY_SQL} SELECT COUNT(*)::int AS total,
             COALESCE(SUM(a.rework_qty) FILTER (WHERE a.kind = 'qc_diperiksa'), 0)::int AS rework_qty,
             COALESCE(SUM(a.qty) FILTER (WHERE a.kind = 'perbaikan_selesai'), 0)::int AS repaired_qty
        FROM activity a ${ACTIVITY_WHERE} AND $4::int IS NULL AND $5::int IS NULL`,
      [...filter, null, null, grp]),
  ]);
  const { total, rework_qty, repaired_qty } = count.rows[0];
  return { items: data.rows, total, summary: { rework_qty, repaired_qty } };
}

export async function listArtisans({ page, limit }) {
  const where = "WHERE is_active AND employment_type = 'borongan'";
  const [data, count] = await Promise.all([
    query(`SELECT id, employee_code, full_name, team_group FROM employees ${where}
           ORDER BY full_name, id LIMIT $1 OFFSET $2`, [limit, (page - 1) * limit]),
    query(`SELECT COUNT(*) AS total FROM employees ${where}`),
  ]);
  return { items: data.rows, total: count.rows[0].total };
}

export async function createBatch(input, userId) {
  const { product_id, employee_id = null, production_date, produced_qty, requirement_id = null } = input;
  return withTransaction(async (client) => {
    const product = await lockProduct(client, product_id);
    // Perajin boleh kosong (batch dari Produksi); kalau diisi harus perajin borongan aktif.
    let employee = null;
    if (employee_id) {
      ({ rows: [employee] } = await client.query(
        "SELECT full_name FROM employees WHERE id = $1 AND is_active AND employment_type = 'borongan' FOR SHARE",
        [employee_id],
      ));
      if (!employee) {
        throw new ApiError(404, 'NOT_FOUND', 'Perajin borongan aktif tidak ditemukan.');
      }
    }
    const requirement = requirement_id ? await lockOpenRequirement(client, requirement_id, product_id) : null;

    const id = randomUUID();
    const batchCode = 'PRD-' + id.replaceAll('-', '').toUpperCase();
    const { rows: [batch] } = await client.query(
      `INSERT INTO production_qc_records AS b (id, batch_code, product_id, employee_id, requirement_id, production_date, produced_qty, recorded_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${BATCH_COLUMNS}`,
      [id, batchCode, product_id, employee_id, requirement_id, production_date, produced_qty, userId],
    );
    return toBatch({
      ...batch, product_sku: product.sku_code, product_name: product.name, product_size: product.size_label,
      employee_name: employee?.full_name ?? null, requirement_code: requirement?.requirement_code ?? null,
    });
  });
}

export function inspectBatch(batchId, input, userId) {
  return recordAction(batchId, 'inspection', { ...input, repaired_qty: 0 }, userId);
}

export function completeRework(batchId, input, userId) {
  return recordAction(batchId, 'rework_completed', { ...input, passed_qty: 0, rework_qty: 0, rejected_qty: 0 }, userId);
}

async function recordAction(batchId, eventType, input, userId) {
  const { request_id, operation_date, passed_qty, rework_qty, rejected_qty, repaired_qty } = input;
  const notes = input.notes || null;
  const payload = [eventType, operation_date, passed_qty, rework_qty, rejected_qty, repaired_qty, notes];
  const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const inspection = eventType === 'inspection';

  return withTransaction(async (client) => {
    // Satu lock batch menyerialkan retry sekaligus inspeksi berbeda yang mengambil antrean yang sama.
    const { rows: [row] } = await client.query(
      `SELECT ${BATCH_COLUMNS}, ${BATCH_DETAILS} FROM production_qc_records b ${BATCH_JOINS}
       WHERE b.id = $1 AND b.deleted_at IS NULL FOR UPDATE OF b`, [batchId],
    );
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'Batch produksi tidak ditemukan.');
    if (row.uses_stages) {
      throw new ApiError(409, 'STAGE_BATCH', 'Batch ini diperiksa per proses (Cetak, Prodo, Cat, Rias, Plastik).');
    }

    const { rows: [existing] } = await client.query(
      `SELECT ${EVENT_COLUMNS}, e.request_fingerprint, e.batch_snapshot FROM production_qc_events e
       WHERE e.batch_id = $1 AND e.request_id = $2`, [batchId, request_id],
    );
    if (existing) {
      const { request_fingerprint, batch_snapshot, ...event } = existing;
      if (request_fingerprint !== fingerprint) {
        throw new ApiError(409, 'REQUEST_CONFLICT', 'ID permintaan sudah dipakai untuk aksi atau isi yang berbeda.');
      }
      return { batch: batch_snapshot, event };
    }

    const before = toBatch(row);
    const requested = inspection ? passed_qty + rework_qty + rejected_qty : repaired_qty;
    const available = inspection ? before.pending_qc_qty : before.rework_qty;
    if (requested > available) {
      throw new ApiError(422, 'QC_QTY_EXCEEDS_AVAILABLE', `Jumlah tersedia ${available}, diminta ${requested}.`, [
        { available_qty: available, requested_qty: requested },
      ]);
    }

    const batch = toBatch({
      ...row,
      passed_qty: row.passed_qty + passed_qty,
      rework_qty: row.rework_qty + rework_qty - repaired_qty,
      rejected_qty: row.rejected_qty + rejected_qty,
    });
    const { rows: [event] } = await client.query(
      `INSERT INTO production_qc_events AS e (batch_id, request_id, event_type, actor_id, operation_date,
        passed_qty, rework_qty, rejected_qty, repaired_qty, notes, request_fingerprint, batch_snapshot)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING ${EVENT_COLUMNS}`,
      [batchId, request_id, eventType, userId, operation_date, passed_qty, rework_qty, rejected_qty, repaired_qty,
        notes, fingerprint, JSON.stringify(batch)],
    );
    if (passed_qty > 0) {
      await applyMovement(client, {
        productId: batch.product_id, type: 'qc_in', qtyChange: passed_qty, reason: `Inspeksi QC ${batch.batch_code}`,
        referenceType: 'production_qc', referenceId: event.id, userId,
      });
    }
    await client.query(
      `UPDATE production_qc_records
          SET passed_qty = $2, rework_qty = $3, rejected_qty = $4, qc_status = $5,
              qc_by = CASE WHEN $6 THEN $7 ELSE qc_by END,
              qc_at = CASE WHEN $6 THEN NOW() ELSE qc_at END,
              qc_notes = CASE WHEN $6 THEN $8 ELSE qc_notes END,
              stock_added_at = CASE WHEN $9 THEN NOW() ELSE stock_added_at END
        WHERE id = $1`,
      [batchId, batch.passed_qty, batch.rework_qty, batch.rejected_qty, batch.qc_status,
        inspection, userId, notes, passed_qty > 0],
    );
    return { batch, event };
  });
}
