import { query, withTransaction } from '../../db.js';
import { ApiError } from '../../utils/http.js';

// Status diturunkan dari batch yang ditautkan, tidak disimpan, sehingga selalu sama dengan hasil QC.
//   dibatalkan: dibatalkan sebelum ada batch
//   selesai   : jumlah lolos QC dari batch tertaut >= jumlah kebutuhan
//   diproses  : sudah ada batch tertaut
//   menunggu  : belum ada batch
const STATUS_SQL = `CASE
  WHEN r.cancelled_at IS NOT NULL THEN 'dibatalkan'
  WHEN COALESCE(b.passed_qty, 0) >= r.requested_qty THEN 'selesai'
  WHEN COALESCE(b.batch_count, 0) > 0 THEN 'diproses'
  ELSE 'menunggu' END`;

const SELECT_SQL = `
  SELECT r.id, r.requirement_code, r.request_date::text AS request_date, r.product_id, r.requested_qty,
         r.source, r.reference_note, r.cancelled_at, r.cancel_reason, r.created_at,
         p.sku_code AS product_sku, p.name AS product_name, p.size_label AS product_size, p.current_stock AS product_stock,
         u.full_name AS created_by_name, cu.full_name AS cancelled_by_name,
         COALESCE(b.batch_count, 0)::int AS batch_count, COALESCE(b.produced_qty, 0)::int AS produced_qty,
         COALESCE(b.passed_qty, 0)::int AS passed_qty, COALESCE(b.batch_codes, '{}') AS batch_codes,
         ${STATUS_SQL} AS status
    FROM production_requirements r
    JOIN products p ON p.id = r.product_id
    JOIN users u ON u.id = r.created_by
    LEFT JOIN users cu ON cu.id = r.cancelled_by
    LEFT JOIN LATERAL (
      SELECT COUNT(*) AS batch_count, SUM(produced_qty) AS produced_qty, SUM(passed_qty) AS passed_qty,
             ARRAY_AGG(batch_code ORDER BY production_date, created_at) AS batch_codes
        FROM production_qc_records WHERE requirement_id = r.id AND deleted_at IS NULL
    ) b ON TRUE`;

// "aktif" = masih perlu dikerjakan (menunggu atau diproses).
const FILTER_SQL = `WHERE $1::text IS NULL
  OR ($1 = 'aktif' AND status IN ('menunggu', 'diproses'))
  OR status = $1`;

export async function listRequirements({ status, page, limit }) {
  const [data, count] = await Promise.all([
    query(`SELECT * FROM (${SELECT_SQL}) x ${FILTER_SQL}
           ORDER BY request_date DESC, created_at DESC, id DESC LIMIT $2 OFFSET $3`,
    [status ?? null, limit, (page - 1) * limit]),
    query(`SELECT COUNT(*) AS total FROM (${SELECT_SQL}) x ${FILTER_SQL}`, [status ?? null]),
  ]);
  return { items: data.rows, total: count.rows[0].total };
}

async function readRequirement(db, id) {
  const { rows: [row] } = await db.query(`${SELECT_SQL} WHERE r.id = $1`, [id]);
  if (!row) throw new ApiError(404, 'NOT_FOUND', 'Kebutuhan produksi tidak ditemukan.');
  return row;
}

export async function createRequirements(items, userId) {
  return withTransaction(async (client) => {
    const created = [];
    for (const item of items) {
      const { rows: [product] } = await client.query(
        'SELECT id FROM products WHERE id = $1 AND is_active', [item.product_id],
      );
      if (!product) throw new ApiError(404, 'NOT_FOUND', 'Produk aktif tidak ditemukan.');
      const { rows: [{ serial }] } = await client.query("SELECT nextval('production_requirement_number_seq') AS serial");
      const { rows: [row] } = await client.query(
        `INSERT INTO production_requirements (requirement_code, request_date, product_id, requested_qty, source, reference_note, created_by)
         VALUES ($1, (NOW() AT TIME ZONE 'Asia/Jakarta')::date, $2, $3, $4, $5, $6) RETURNING id`,
        [`KB-${String(serial).padStart(5, '0')}`, item.product_id, item.requested_qty, item.source,
          item.reference_note || null, userId],
      );
      created.push(await readRequirement(client, row.id));
    }
    return created;
  });
}

export async function cancelRequirement(id, reason, userId) {
  return withTransaction(async (client) => {
    const { rows: [row] } = await client.query(
      'SELECT id, cancelled_at FROM production_requirements WHERE id = $1 FOR UPDATE', [id],
    );
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'Kebutuhan produksi tidak ditemukan.');
    if (row.cancelled_at) throw new ApiError(409, 'INVALID_STATUS_TRANSITION', 'Kebutuhan produksi sudah dibatalkan.');
    const { rows: [{ count }] } = await client.query(
      'SELECT COUNT(*)::int AS count FROM production_qc_records WHERE requirement_id = $1 AND deleted_at IS NULL', [id],
    );
    if (count > 0) {
      throw new ApiError(409, 'INVALID_STATUS_TRANSITION', 'Kebutuhan yang sudah dikerjakan Produksi tidak bisa dibatalkan.');
    }
    await client.query(
      `UPDATE production_requirements SET cancelled_at = NOW(), cancelled_by = $2, cancel_reason = $3 WHERE id = $1`,
      [id, userId, reason],
    );
    return readRequirement(client, id);
  });
}

/**
 * Dipakai saat Produksi mencatat batch untuk sebuah kebutuhan. Mengunci baris kebutuhan agar
 * pembatalan dan pencatatan batch tidak berjalan bersamaan.
 */
export async function lockOpenRequirement(client, requirementId, productId) {
  const { rows: [row] } = await client.query(
    'SELECT id, requirement_code, product_id, requested_qty, cancelled_at FROM production_requirements WHERE id = $1 FOR UPDATE',
    [requirementId],
  );
  if (!row) throw new ApiError(404, 'NOT_FOUND', 'Kebutuhan produksi tidak ditemukan.');
  if (row.cancelled_at) throw new ApiError(409, 'INVALID_STATUS_TRANSITION', 'Kebutuhan produksi ini sudah dibatalkan.');
  if (row.product_id !== productId) {
    throw new ApiError(422, 'VALIDATION_ERROR', 'Produk batch harus sama dengan produk pada kebutuhan.', [{ field: 'product_id' }]);
  }
  const { rows: [{ passed }] } = await client.query(
    'SELECT COALESCE(SUM(passed_qty), 0)::int AS passed FROM production_qc_records WHERE requirement_id = $1',
    [requirementId],
  );
  if (passed >= row.requested_qty) {
    throw new ApiError(409, 'INVALID_STATUS_TRANSITION', 'Kebutuhan produksi ini sudah terpenuhi.');
  }
  return row;
}
