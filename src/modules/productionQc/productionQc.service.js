import { createHash, randomUUID } from 'node:crypto';
import { query, withTransaction } from '../../db.js';
import { ApiError } from '../../utils/http.js';
import { applyMovement, lockProduct } from '../stock/stock.service.js';
import { lockOpenRequirement } from '../productionRequirements/productionRequirements.service.js';

const BATCH_COLUMNS = `b.id, b.batch_code, b.product_id, b.employee_id, b.requirement_id, b.production_date::text AS production_date,
  b.produced_qty, b.passed_qty, b.rework_qty, b.rejected_qty`;
const BATCH_DETAILS = `p.sku_code AS product_sku, p.name AS product_name, p.size_label AS product_size,
  w.full_name AS employee_name, rq.requirement_code`;
const BATCH_JOINS = `JOIN products p ON p.id = b.product_id LEFT JOIN employees w ON w.id = b.employee_id
  LEFT JOIN production_requirements rq ON rq.id = b.requirement_id`;
const EVENT_COLUMNS = `e.id, e.batch_id, e.request_id, e.event_type, e.actor_id, e.operation_date::text AS operation_date,
  e.passed_qty, e.rework_qty, e.rejected_qty, e.repaired_qty, e.notes, e.created_at`;

function toBatch(batch) {
  const pending = batch.produced_qty - batch.passed_qty - batch.rework_qty - batch.rejected_qty;
  let status = 'rejected';
  if (pending > 0) status = 'pending';
  else if (batch.rework_qty > 0) status = 'rework';
  else if (batch.passed_qty > 0) status = 'passed';
  return { ...batch, pending_qc_qty: pending, qc_status: status };
}

export async function listBatches({ queue, page, limit }) {
  const where = `WHERE $1::text IS NULL
    OR ($1 = 'pending' AND b.produced_qty > b.passed_qty + b.rework_qty + b.rejected_qty)
    OR ($1 = 'rework' AND b.rework_qty > 0)`;
  const [data, count] = await Promise.all([
    query(`SELECT ${BATCH_COLUMNS}, ${BATCH_DETAILS} FROM production_qc_records b ${BATCH_JOINS} ${where}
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

export async function listArtisans({ page, limit }) {
  const where = "WHERE is_active AND employment_type = 'borongan'";
  const [data, count] = await Promise.all([
    query(`SELECT id, employee_code, full_name FROM employees ${where}
           ORDER BY full_name, id LIMIT $1 OFFSET $2`, [limit, (page - 1) * limit]),
    query(`SELECT COUNT(*) AS total FROM employees ${where}`),
  ]);
  return { items: data.rows, total: count.rows[0].total };
}

export async function createBatch(input, userId) {
  const { product_id, employee_id, production_date, produced_qty, requirement_id = null } = input;
  return withTransaction(async (client) => {
    const product = await lockProduct(client, product_id);
    const { rows: [employee] } = await client.query(
      "SELECT full_name FROM employees WHERE id = $1 AND is_active AND employment_type = 'borongan' FOR SHARE",
      [employee_id],
    );
    if (!employee) {
      throw new ApiError(404, 'NOT_FOUND', 'Perajin borongan aktif tidak ditemukan.');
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
      employee_name: employee.full_name, requirement_code: requirement?.requirement_code ?? null,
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
       WHERE b.id = $1 FOR UPDATE OF b`, [batchId],
    );
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'Batch produksi tidak ditemukan.');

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
