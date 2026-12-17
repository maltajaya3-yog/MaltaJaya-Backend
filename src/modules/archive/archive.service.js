import { query, withTransaction } from '../../db.js';
import { ROLES } from '../../roles.js';
import { ApiError } from '../../utils/http.js';

// Arsip (soft delete) untuk pelanggan, batch produksi, draf payroll, dan karyawan.
// - Arsipkan: data disembunyikan dari menu (deleted_at terisi), bisa dipulihkan.
// - Hapus permanen: manual dari halaman Arsip, atau otomatis setelah masa simpan (app_settings).
//   Data yang punya riwayat transaksi tidak pernah dihapus permanen agar laporan lama tetap utuh;
//   data seperti itu tetap tersimpan di arsip.

const RETENTION_KEY = 'archive_retention_days';
export const MAX_RETENTION_DAYS = 3650;

const { OWNER_MANAGER, PRODUKSI } = ROLES;

/**
 * Definisi per jenis. Semua potongan SQL memakai alias tabel `t`.
 * - check(client, row): aturan bisnis sebelum diarsipkan (lempar ApiError bila ditolak).
 * - history: kondisi SQL "punya riwayat" → tidak boleh dihapus permanen.
 */
export const TYPES = {
  customer: {
    label: 'Pelanggan',
    table: 'customers',
    name: 't.name',
    code: 't.customer_code',
    archiveSet: 'is_active = FALSE',
    restoreSet: 'is_active = TRUE',
    archiveRoles: [OWNER_MANAGER],
    history: `(EXISTS (SELECT 1 FROM sales_invoices x WHERE x.customer_id = t.id)
      OR EXISTS (SELECT 1 FROM receivable_entries x WHERE x.customer_id = t.id))`,
    async check(client, row) {
      const { rows: [{ balance }] } = await client.query(
        'SELECT COALESCE(SUM(debit - credit), 0)::bigint AS balance FROM receivable_entries WHERE customer_id = $1', [row.id],
      );
      if (balance > 0) {
        throw new ApiError(409, 'HAS_RECEIVABLE', `Pelanggan masih punya sisa piutang Rp${balance.toLocaleString('id-ID')}. Lunasi dulu sebelum diarsipkan.`);
      }
    },
  },
  batch: {
    label: 'Batch produksi',
    table: 'production_qc_records',
    name: `t.batch_code || ' · ' || (SELECT p.name FROM products p WHERE p.id = t.product_id)`,
    code: 't.batch_code',
    archiveRoles: [OWNER_MANAGER, PRODUKSI],
    history: `(t.stock_added_at IS NOT NULL
      OR EXISTS (SELECT 1 FROM production_qc_events x WHERE x.batch_id = t.id)
      OR EXISTS (SELECT 1 FROM production_stage_events x WHERE x.batch_id = t.id))`,
    async check(client, row) {
      if (row.has_history) {
        throw new ApiError(409, 'HAS_HISTORY', 'Batch yang sudah diperiksa QC tidak bisa dibatalkan. Hanya batch yang belum diperiksa sama sekali.');
      }
    },
  },
  payroll: {
    label: 'Draf payroll',
    table: 'payroll_periods',
    name: 't.period_name',
    code: `TO_CHAR(t.start_date, 'DD-MM-YYYY') || ' – ' || TO_CHAR(t.end_date, 'DD-MM-YYYY')`,
    archiveRoles: [OWNER_MANAGER],
    history: "(t.status <> 'draft')",
    async check(client, row) {
      if (row.has_history) throw new ApiError(409, 'INVALID_STATUS_TRANSITION', 'Hanya payroll berstatus draf yang bisa diarsipkan.');
    },
    async beforeRestore(client, row) {
      const { rows: [overlap] } = await client.query(
        `SELECT period_name FROM payroll_periods
          WHERE deleted_at IS NULL AND id <> $1 AND start_date <= $3::date AND end_date >= $2::date LIMIT 1`,
        [row.id, row.start_date, row.end_date],
      );
      if (overlap) {
        throw new ApiError(409, 'REQUEST_CONFLICT', `Tanggalnya bertumpang tindih dengan ${overlap.period_name}. Arsipkan periode itu dulu.`);
      }
    },
  },
  employee: {
    label: 'Karyawan',
    table: 'employees',
    name: 't.full_name',
    code: 't.employee_code',
    archiveSet: 'is_active = FALSE',
    restoreSet: 'is_active = TRUE',
    archiveRoles: [OWNER_MANAGER],
    history: `(EXISTS (SELECT 1 FROM daily_attendances x WHERE x.employee_id = t.id)
      OR EXISTS (SELECT 1 FROM payroll_items x WHERE x.employee_id = t.id)
      OR EXISTS (SELECT 1 FROM production_stage_events x WHERE x.employee_id = t.id))`,
    async check(client, row) {
      const { rows: [{ open }] } = await client.query(
        `SELECT EXISTS (SELECT 1 FROM payroll_items i JOIN payroll_periods pp ON pp.id = i.payroll_period_id
                         WHERE i.employee_id = $1 AND pp.status <> 'paid' AND pp.deleted_at IS NULL) AS open`, [row.id],
      );
      if (open) {
        throw new ApiError(409, 'OPEN_PAYROLL', 'Karyawan masih ada di draf payroll yang belum dibayar. Bayar atau arsipkan draf itu dulu.');
      }
    },
  },
};

function typeOf(type) {
  const def = TYPES[type];
  if (!def) throw new ApiError(400, 'VALIDATION_ERROR', 'Jenis arsip tidak dikenal.');
  return def;
}

export function canArchive(type, role) {
  return typeOf(type).archiveRoles.includes(role);
}

async function readRow(client, def, id, { archived, lock = false }) {
  const extra = def.table === 'payroll_periods' ? ', t.start_date::text, t.end_date::text' : '';
  const { rows: [row] } = await client.query(
    `SELECT t.id, ${def.name} AS name, ${def.history} AS has_history ${extra}
       FROM ${def.table} t
      WHERE t.id = $1 AND t.deleted_at IS ${archived ? 'NOT NULL' : 'NULL'} ${lock ? 'FOR UPDATE OF t' : ''}`,
    [id],
  );
  if (!row) throw new ApiError(404, 'NOT_FOUND', `${def.label} ${archived ? 'di arsip ' : ''}tidak ditemukan.`);
  return row;
}

export async function archiveItem(type, id, { userId, reason }) {
  const def = typeOf(type);
  return withTransaction(async (client) => {
    const row = await readRow(client, def, id, { archived: false, lock: true });
    await def.check(client, row);
    const set = ['deleted_at = NOW()', 'deleted_by = $2', 'delete_reason = $3', def.archiveSet].filter(Boolean).join(', ');
    await client.query(`UPDATE ${def.table} SET ${set} WHERE id = $1`, [id, userId, reason]);
    return { id, type, name: row.name };
  });
}

export async function restoreItem(type, id) {
  const def = typeOf(type);
  return withTransaction(async (client) => {
    const row = await readRow(client, def, id, { archived: true, lock: true });
    if (def.beforeRestore) await def.beforeRestore(client, row);
    const set = ['deleted_at = NULL', 'deleted_by = NULL', 'delete_reason = NULL', def.restoreSet].filter(Boolean).join(', ');
    await client.query(`UPDATE ${def.table} SET ${set} WHERE id = $1`, [id]);
    return { id, type, name: row.name };
  });
}

/** Hapus permanen satu data arsip; ditolak bila punya riwayat transaksi. */
export async function purgeItem(type, id) {
  const def = typeOf(type);
  return withTransaction(async (client) => {
    const row = await readRow(client, def, id, { archived: true, lock: true });
    if (row.has_history) {
      throw new ApiError(409, 'HAS_HISTORY', `${def.label} ini punya riwayat transaksi, jadi tetap disimpan di arsip agar laporan lama utuh.`);
    }
    try {
      await client.query('SAVEPOINT purge_item');
      await client.query(`DELETE FROM ${def.table} WHERE id = $1`, [id]);
    } catch (err) {
      if (err.code !== '23503') throw err;
      await client.query('ROLLBACK TO SAVEPOINT purge_item');
      throw new ApiError(409, 'HAS_HISTORY', `${def.label} ini masih dirujuk data lain, jadi tetap disimpan di arsip.`);
    }
    return { id, type, name: row.name };
  });
}

export async function getRetentionDays(db = { query }) {
  const { rows: [row] } = await db.query('SELECT value FROM app_settings WHERE key = $1', [RETENTION_KEY]);
  const days = Number(row?.value ?? 30);
  return Number.isInteger(days) && days >= 0 ? days : 30;
}

export async function setRetentionDays(days, userId) {
  await query(
    `INSERT INTO app_settings (key, value, updated_by, updated_at) VALUES ($1, $2, $3, NOW())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [RETENTION_KEY, String(days), userId],
  );
  return { retention_days: days };
}

/** Daftar semua data arsip (terbaru dulu), dengan tanggal hapus permanen otomatisnya. */
export async function listArchive({ type = null, search = '', page, limit }) {
  const days = await getRetentionDays();
  const parts = Object.entries(TYPES)
    .filter(([key]) => !type || key === type)
    .map(([key, def]) => `SELECT '${key}' AS type, t.id, ${def.name} AS name, ${def.code} AS code,
        t.deleted_at, t.delete_reason, u.full_name AS deleted_by_name, ${def.history} AS has_history
        FROM ${def.table} t LEFT JOIN users u ON u.id = t.deleted_by WHERE t.deleted_at IS NOT NULL`);
  const base = `SELECT * FROM (${parts.join(' UNION ALL ')}) a
    WHERE ($1 = '' OR a.name ILIKE '%' || $1 || '%' OR a.code ILIKE '%' || $1 || '%')`;
  const [data, count] = await Promise.all([
    query(`${base} ORDER BY a.deleted_at DESC, a.id LIMIT $2 OFFSET $3`, [search, limit, (page - 1) * limit]),
    query(`SELECT COUNT(*)::int AS total FROM (${base}) c`, [search]),
  ]);
  const items = data.rows.map((row) => ({
    ...row,
    // null = tidak dihapus otomatis (masa simpan 0, atau punya riwayat).
    purge_at: days > 0 && !row.has_history ? new Date(row.deleted_at.getTime() + days * 86_400_000).toISOString() : null,
  }));
  return { items, total: count.rows[0].total, retention_days: days };
}

/**
 * Hapus permanen otomatis: data arsip yang lebih lama dari masa simpan dan tidak punya riwayat.
 * Dipanggil berkala oleh server. Mengembalikan jumlah baris yang dihapus per jenis.
 */
export async function purgeExpired() {
  const days = await getRetentionDays();
  if (days === 0) return {};
  const result = {};
  for (const [key, def] of Object.entries(TYPES)) {
    const { rows } = await query(
      `SELECT t.id FROM ${def.table} t
        WHERE t.deleted_at IS NOT NULL AND t.deleted_at < NOW() - ($1::int * INTERVAL '1 day') AND NOT ${def.history}`,
      [days],
    );
    // Per baris: satu data yang ternyata masih dirujuk (FK) tidak menggagalkan penghapusan data lain.
    for (const { id } of rows) {
      try {
        const { rowCount } = await query(`DELETE FROM ${def.table} WHERE id = $1 AND deleted_at IS NOT NULL`, [id]);
        if (rowCount) result[key] = (result[key] ?? 0) + 1;
      } catch (err) {
        if (err.code !== '23503') throw err;
      }
    }
  }
  return result;
}
