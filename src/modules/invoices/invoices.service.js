import { createHash, randomUUID } from 'node:crypto';
import { query, withTransaction } from '../../db.js';
import { applyMovement, lockProduct } from '../stock/stock.service.js';
import { ApiError } from '../../utils/http.js';
import { invoiceOutstandingSql, invoicePaymentTotalsJoin, invoiceReceivableSql, jakartaTodaySql } from './invoiceBalances.js';

const projection = `
  SELECT i.id, i.invoice_number, i.invoice_date::text, i.payment_type, i.due_date::text,
         i.subtotal, i.shipping_cost, i.shipping_on_account, i.total_amount, i.status, i.notes, i.customer_id,
         ${invoiceReceivableSql} AS receivable_amount,
         COALESCE(i.buyer_name_snapshot, c.name) AS buyer_name,
         COALESCE(i.buyer_code_snapshot, c.customer_code) AS customer_code,
         COALESCE(i.buyer_city_snapshot, c.city) AS customer_city,
         COALESCE(i.buyer_phone_snapshot, c.phone) AS customer_phone,
         u.full_name AS created_by_name,
         COALESCE(lines.quantity, 0) AS quantity,
         (${invoiceOutstandingSql})::bigint AS outstanding
  FROM sales_invoices i
  LEFT JOIN customers c ON c.id = i.customer_id
  JOIN users u ON u.id = i.created_by
  LEFT JOIN LATERAL (SELECT SUM(qty) AS quantity FROM invoice_items WHERE invoice_id = i.id) lines ON TRUE
  ${invoicePaymentTotalsJoin}`;

const statusProjection = `SELECT data.*,
  CASE WHEN outstanding = 0 THEN 'lunas'
       WHEN due_date::date < ${jakartaTodaySql} THEN 'jatuh_tempo'
       ELSE 'belum_lunas' END AS payment_status
  FROM data`;

export async function listInvoices({ page, limit, search = '', payment_status = '' }) {
  const scoped = `WITH data AS (${projection}
    WHERE i.status = 'confirmed' AND ($1 = '' OR i.invoice_number ILIKE '%' || $1 || '%'
      OR COALESCE(i.buyer_name_snapshot, c.name) ILIKE '%' || $1 || '%'
      OR COALESCE(i.buyer_code_snapshot, c.customer_code) ILIKE '%' || $1 || '%')),
    scoped AS (${statusProjection})
    SELECT * FROM scoped WHERE ($2 = '' OR payment_status = $2)`;
  const [list, count] = await Promise.all([
    query(`SELECT * FROM (${scoped}) invoices
           ORDER BY invoice_date DESC, invoice_number DESC LIMIT $3 OFFSET $4`, [search, payment_status, limit, (page - 1) * limit]),
    query(`SELECT count(*) AS total FROM (${scoped}) invoices`, [search, payment_status]),
  ]);
  return { rows: list.rows, total: count.rows[0].total };
}

async function readInvoice(db, id, role) {
  const { rows: [invoice] } = await db.query(`WITH data AS (${projection} WHERE i.id = $1 AND i.status = 'confirmed')
    ${statusProjection}`, [id]);
  if (!invoice) throw new ApiError(404, 'NOT_FOUND', 'Nota tidak ditemukan.');
  const { rows: items } = await db.query(
    `SELECT id, product_id, sku_snapshot, product_name_snapshot, qty, unit_price_snapshot, line_total
     FROM invoice_items WHERE invoice_id = $1 ORDER BY line_no`, [id],
  );
  const payments = role === 'owner_manager' && (invoice.payment_type === 'tempo' || invoice.shipping_on_account)
    ? (await db.query(`SELECT r.id, r.entry_date::text, r.description, r.credit, u.full_name
                       FROM receivable_entries r JOIN users u ON r.created_by = u.id
                       WHERE r.invoice_id = $1 AND r.entry_type = 'pembayaran'
                       ORDER BY r.entry_date, r.created_at, r.id`, [id])).rows
    : [];
  return { ...invoice, items, payments };
}

export function getInvoice(id, role) {
  return readInvoice({ query }, id, role);
}

function validateInvoiceDate(date) {
  const parsed = new Date(date + 'T00:00:00Z');
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta' }).format();
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date || date > today || date.startsWith('0000')) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Tanggal nota tidak valid atau melebihi hari ini.', [{ field: 'invoice_date' }]);
  }
}

/**
 * Pelanggan perorangan/gereja dengan nama sama (tanpa beda huruf/spasi) dipakai ulang; bila belum ada, dibuat.
 * Kunci advisory per nama mencegah dua nota bersamaan membuat pelanggan kembar.
 */
async function findOrCreateBuyer(client, name, type) {
  const clean = name.trim().replace(/\s+/g, ' ');
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`buyer:${type}:${clean.toLowerCase()}`]);
  const columns = 'id, customer_code, name, city, phone, default_term_days';
  const { rows: [existing] } = await client.query(
    `SELECT ${columns} FROM customers
      WHERE is_active AND customer_type = $1 AND LOWER(name) = LOWER($2) ORDER BY created_at LIMIT 1`,
    [type, clean],
  );
  if (existing) return existing;
  const prefix = type === 'gereja' ? 'GRJ' : 'PRG';
  const code = `${prefix}-${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`;
  const { rows: [created] } = await client.query(
    `INSERT INTO customers (customer_code, name, customer_type, notes)
     VALUES ($1, $2, $3, 'Didaftarkan otomatis dari nota berongkir') RETURNING ${columns}`,
    [code, clean, type],
  );
  return created;
}

export async function createInvoice(input, user) {
  validateInvoiceDate(input.invoice_date);
  const { request_id, ...payload } = input;
  const id = request_id ?? randomUUID();
  const fingerprint = request_id ? createHash('sha256').update(JSON.stringify(payload)).digest('hex') : null;

  return withTransaction(async (client) => {
    if (request_id) {
      // Serialisasi retry untuk ID yang sama sebelum memeriksa atau membuat nota.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [id]);
      const { rows: [existing] } = await client.query('SELECT created_by, request_fingerprint FROM sales_invoices WHERE id = $1', [id]);
      if (existing) {
        if (existing.created_by !== user.id || existing.request_fingerprint !== fingerprint) {
          throw new ApiError(409, 'REQUEST_CONFLICT', 'Permintaan nota ini sudah dipakai untuk data yang berbeda.');
        }
        return { invoice: await readInvoice(client, id, user.role), reused: true };
      }
    }

    let customer;
    if (input.customer_id) {
      ({ rows: [customer] } = await client.query(
        `SELECT id, customer_code, name, city, phone, default_term_days, customer_type
         FROM customers WHERE id = $1 AND is_active`, [input.customer_id],
      ));
      if (!customer) throw new ApiError(404, 'NOT_FOUND', 'Pelanggan aktif tidak ditemukan.');
      // Tempo (utang) hanya untuk toko rekanan. Perorangan/gereja/lainnya wajib tunai; piutang mereka hanya dari ongkir.
      if (input.payment_type === 'tempo' && customer.customer_type !== 'toko') {
        throw new ApiError(422, 'TEMPO_NOT_ALLOWED', 'Pembayaran tempo hanya untuk toko rekanan. Pelanggan ini wajib bayar tunai.',
          [{ field: 'payment_type' }]);
      }
    } else if (input.shipping_cost > 0) {
      // Ongkir selalu masuk piutang, jadi pembeli perorangan/gereja didaftarkan sebagai pelanggan agar punya buku piutang.
      customer = await findOrCreateBuyer(client, input.buyer_name, input.buyer_type ?? 'perorangan');
    }

    const totalsByProduct = new Map();
    for (const item of input.items) totalsByProduct.set(item.product_id, (totalsByProduct.get(item.product_id) ?? 0) + item.qty);

    const products = new Map();
    // Semua transaksi mengunci produk dengan urutan yang sama.
    for (const [productId, qty] of [...totalsByProduct].sort(([a], [b]) => a.localeCompare(b))) {
      const p = await lockProduct(client, productId);
      if (p.selling_price == null) throw new ApiError(422, 'PRICE_UNVERIFIED', `Harga ${p.sku_code} belum terverifikasi.`);
      if (!p.stock_initialized_at) throw new ApiError(422, 'STOCK_UNINITIALIZED', `${p.sku_code} belum memiliki saldo awal.`);
      if (qty > p.current_stock) {
        throw new ApiError(422, 'INSUFFICIENT_STOCK', `Stok ${p.sku_code} tersedia ${p.current_stock}, diminta ${qty}.`, [
          { sku_code: p.sku_code, available_stock: p.current_stock, requested_qty: qty },
        ]);
      }
      products.set(productId, p);
    }

    const subtotal = input.items.reduce((sum, item) => sum + products.get(item.product_id).selling_price * item.qty, 0);
    const total = subtotal + input.shipping_cost;
    const { rows: [{ serial }] } = await client.query("SELECT nextval('sales_invoice_number_seq') AS serial");
    const month = input.invoice_date.slice(0, 7).replace('-', '/');
    const no = `MJ/${month}/${String(serial).padStart(4, '0')}`;
    const tempo = input.payment_type === 'tempo';
    // Ongkir tidak dicetak di nota; selalu ditagihkan lewat piutang toko, juga untuk nota tunai.
    const shippingOnAccount = input.shipping_cost > 0;
    // Nota tunai dengan ongkir memakai tempo default toko sebagai jatuh tempo ongkirnya.
    const days = tempo ? (input.term_days ?? customer.default_term_days) : shippingOnAccount ? customer.default_term_days : null;
    await client.query(
      `INSERT INTO sales_invoices (id, invoice_number, invoice_date, customer_id, buyer_name_snapshot, buyer_code_snapshot,
       buyer_city_snapshot, buyer_phone_snapshot, request_fingerprint, payment_type, due_date, subtotal, shipping_cost,
       shipping_courier, shipping_on_account, total_amount, status, stock_deducted_at, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$3::date + $11::int,$12,$13,$14,$18,$15,'confirmed',NOW(),$16,$17)`,
      [id, no, input.invoice_date, customer?.id ?? null, customer?.name ?? input.buyer_name, customer?.customer_code ?? null,
        customer?.city ?? null, customer?.phone ?? null, fingerprint, input.payment_type, days, subtotal, input.shipping_cost,
        input.shipping_courier ?? null, total, input.notes, user.id, shippingOnAccount],
    );
    for (const [line, item] of input.items.entries()) {
      const p = products.get(item.product_id);
      await client.query(
        `INSERT INTO invoice_items (invoice_id, product_id, line_no, sku_snapshot, product_name_snapshot, qty, unit_price_snapshot, line_total)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, p.id, line + 1, p.sku_code, p.name, item.qty, p.selling_price, item.qty * p.selling_price],
      );
    }
    for (const [productId, qty] of totalsByProduct) {
      await applyMovement(client, { productId, type: 'invoice_out', qtyChange: -qty, reason: `Nota ${no}`,
        referenceType: 'invoice', referenceId: id, userId: user.id });
    }
    // Piutang: bon untuk subtotal (hanya tempo) dan ongkir sebagai debit terpisah (tempo maupun tunai).
    for (const [type, amount] of [['bon', tempo ? subtotal : 0], ['ongkir', input.shipping_cost]]) {
      if (!amount) continue;
      await client.query(
        `INSERT INTO receivable_entries (customer_id, invoice_id, entry_date, due_date, entry_type, description, debit, created_by)
         SELECT customer_id, id, invoice_date, due_date, $2, $3, $4, created_by FROM sales_invoices WHERE id = $1`,
        [id, type, `${type === 'bon' ? 'Nota' : 'Ongkir nota'} ${no}`, amount],
      );
    }
    // Nota tunai: kas masuk hanya harga barang; ongkirnya menunggu dibayar lewat piutang.
    if (!tempo && subtotal > 0) {
      await client.query(
        `INSERT INTO cash_transactions (transaction_date, direction, category, description, amount, reference_type, reference_id, created_by)
         VALUES ($1,'in','penjualan_tunai',$2,$3,'invoice',$4,$5)`,
        [input.invoice_date, `Nota ${no}`, subtotal, id, user.id],
      );
    }
    return { invoice: await readInvoice(client, id, user.role), reused: false };
  });
}

/**
 * Catat/ubah ongkir setelah barang dikirim. Ongkir selalu ditagihkan lewat piutang pelanggan
 * (pembeli umum didaftarkan otomatis). Tidak boleh di bawah jumlah yang sudah dibayar lewat piutang.
 */
export async function setInvoiceShipping(id, { shipping_cost: cost, buyer_type }, user) {
  return withTransaction(async (client) => {
    const { rows: [inv] } = await client.query(
      `SELECT i.*, COALESCE(paid.amount, 0)::bigint AS paid_amount
       FROM sales_invoices i ${invoicePaymentTotalsJoin}
       WHERE i.id = $1 AND i.status = 'confirmed' FOR UPDATE OF i`, [id],
    );
    if (!inv) throw new ApiError(404, 'NOT_FOUND', 'Nota tidak ditemukan.');
    if (inv.shipping_cost > 0 && !inv.shipping_on_account) {
      throw new ApiError(409, 'SHIPPING_PRINTED', 'Ongkir nota ini sudah tercetak di nota sehingga tidak bisa diubah.');
    }
    const tempo = inv.payment_type === 'tempo';
    const receivable = tempo ? inv.subtotal + cost : cost;
    if (receivable < Number(inv.paid_amount)) {
      throw new ApiError(422, 'BELOW_PAID', `Ongkir tidak boleh membuat tagihan di bawah yang sudah dibayar (Rp${Number(inv.paid_amount).toLocaleString('id-ID')}).`);
    }

    let customerId = inv.customer_id;
    let customerCode = inv.buyer_code_snapshot;
    let termDays = null;
    if (cost > 0 && !customerId) {
      const buyer = await findOrCreateBuyer(client, inv.buyer_name_snapshot, buyer_type ?? 'perorangan');
      customerId = buyer.id;
      customerCode = buyer.customer_code;
      termDays = buyer.default_term_days;
    } else if (cost > 0 && !tempo && !inv.due_date) {
      ({ rows: [{ default_term_days: termDays }] } = await client.query('SELECT default_term_days FROM customers WHERE id = $1', [customerId]));
    }
    // Nota tunai: jatuh tempo ongkir dihitung dari hari ongkir dicatat.
    const dueDate = tempo ? inv.due_date : cost > 0 ? (inv.due_date ?? null) : null;
    await client.query(
      `UPDATE sales_invoices SET customer_id = $2, buyer_code_snapshot = $3, shipping_cost = $4,
         total_amount = subtotal + $4, shipping_on_account = $5,
         due_date = CASE WHEN $6::date IS NOT NULL THEN $6::date
                         WHEN $7::int IS NOT NULL THEN ${jakartaTodaySql} + $7::int ELSE NULL END
       WHERE id = $1`,
      [id, customerId, customerCode, cost, cost > 0, dueDate, termDays],
    );

    const { rows: [entry] } = await client.query(
      `SELECT id FROM receivable_entries WHERE invoice_id = $1 AND entry_type = 'ongkir' ORDER BY created_at LIMIT 1`, [id],
    );
    if (cost > 0 && entry) {
      await client.query(
        `UPDATE receivable_entries r SET debit = $2, customer_id = i.customer_id, due_date = i.due_date
         FROM sales_invoices i WHERE r.id = $1 AND i.id = r.invoice_id`, [entry.id, cost],
      );
    } else if (cost > 0) {
      await client.query(
        `INSERT INTO receivable_entries (customer_id, invoice_id, entry_date, due_date, entry_type, description, debit, created_by)
         SELECT customer_id, id, ${jakartaTodaySql}, due_date, 'ongkir', $2, $3, $4 FROM sales_invoices WHERE id = $1`,
        [id, `Ongkir nota ${inv.invoice_number}`, cost, user.id],
      );
    } else if (entry) {
      await client.query('DELETE FROM receivable_entries WHERE id = $1', [entry.id]);
    }
    return readInvoice(client, id, user.role);
  });
}
