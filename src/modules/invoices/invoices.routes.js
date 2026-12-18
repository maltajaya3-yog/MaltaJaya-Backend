import { Router } from 'express';
import Joi from 'joi';
import { query } from '../../db.js';
import { requireRole } from '../../middleware/auth.js';
import { ApiError, asyncHandler, ok, pageMeta } from '../../utils/http.js';
import { requireUuid, validate } from '../../utils/validate.js';
import { createInvoice, getInvoice, listInvoices, setInvoiceShipping } from './invoices.service.js';
import { customerLedgerHandlers } from '../receivables/receivables.routes.js';

const canUseInvoices = requireRole('owner_manager', 'inventory');
const uuid = Joi.string().guid({ version: ['uuidv4'] });
const text = (max) => Joi.string().trim().min(1).max(max);
const pagination = {
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(25),
};

const listSchema = Joi.object({
  ...pagination,
  search: text(100),
  payment_status: Joi.string().valid('lunas', 'belum_lunas', 'jatuh_tempo'),
});

const createSchema = Joi.object({
  request_id: uuid,
  customer_id: uuid,
  buyer_name: text(150),
  // Jenis pembeli umum; dipakai saat pembeli didaftarkan otomatis karena notanya punya ongkir (piutang).
  buyer_type: Joi.string().valid('perorangan', 'gereja').when('buyer_name', { is: Joi.exist(), then: Joi.optional(), otherwise: Joi.forbidden() }),
  invoice_date: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).required(),
  payment_type: Joi.string().valid('tunai', 'tempo').required(),
  term_days: Joi.number().integer().min(7).max(180).when('payment_type', {
    is: 'tempo', then: Joi.optional(), otherwise: Joi.forbidden(),
  }),
  notes: text(200).allow('', null).default(null),
  status: Joi.string().valid('confirmed').default('confirmed'),
  shipping_cost: Joi.number().integer().min(0).max(1_000_000_000).default(0),
  shipping_courier: text(100).allow('', null),
  items: Joi.array().items(Joi.object({
    product_id: uuid.required(),
    qty: Joi.number().integer().min(1).max(10_000).required(),
  })).min(1).max(50).required(),
}).xor('customer_id', 'buyer_name').when(Joi.object({ payment_type: 'tempo' }).unknown(), {
  then: Joi.object({ customer_id: uuid.required(), buyer_name: Joi.forbidden() }),
});

const shippingSchema = Joi.object({
  shipping_cost: Joi.number().integer().min(0).max(1_000_000_000).required(),
  buyer_type: Joi.string().valid('perorangan', 'gereja'),
});

const customerList = Joi.object({ ...pagination, search: text(100), type: Joi.string().valid('toko', 'gereja', 'perorangan', 'lainnya') });
const customerCreate = Joi.object({
  customer_code: text(32).uppercase().required(),
  name: text(150).required(),
  city: text(100).required(),
  phone: text(30).pattern(/^\+?[0-9 ()-]{8,29}$/).allow('', null),
});

// Ubah toko: kirim field yang berubah saja. Nota lama ikut menampilkan data toko terbaru.
const customerUpdate = Joi.object({
  customer_code: text(32).uppercase(),
  name: text(150),
  city: text(100),
  phone: text(30).pattern(/^\+?[0-9 ()-]{8,29}$/).allow('', null),
}).min(1);

export const invoiceRoutes = Router();
export const customerRoutes = Router();

invoiceRoutes.get('/', canUseInvoices, asyncHandler(async (req, res) => {
  const filters = validate(listSchema, req.query);
  const { rows, total } = await listInvoices(filters);
  return ok(res, rows, { meta: pageMeta(filters, total) });
}));

invoiceRoutes.get('/:id', canUseInvoices, asyncHandler(async (req, res) => {
  const invoice = await getInvoice(requireUuid(req.params.id, 'Nota'), req.user.role);
  return ok(res, invoice);
}));

invoiceRoutes.post('/', canUseInvoices, asyncHandler(async (req, res) => {
  const { invoice, reused } = await createInvoice(validate(createSchema, req.body), req.user);
  return ok(res, invoice, { status: reused ? 200 : 201, message: 'Nota disimpan' });
}));

invoiceRoutes.put('/:id/shipping', canUseInvoices, asyncHandler(async (req, res) => {
  const invoice = await setInvoiceShipping(requireUuid(req.params.id, 'Nota'), validate(shippingSchema, req.body), req.user);
  return ok(res, invoice, { message: 'Ongkir dicatat' });
}));

customerRoutes.get('/', canUseInvoices, asyncHandler(async (req, res) => {
  const filters = validate(customerList, req.query);
  const search = filters.search ?? '';
  const type = filters.type ?? '';
  // `typeParam` = nomor parameter jenis pelanggan ('' = semua jenis).
  const where = (typeParam) => `WHERE is_active AND ($1 = '' OR customer_code ILIKE '%' || $1 || '%' OR name ILIKE '%' || $1 || '%')
    AND (${typeParam} = '' OR customer_type = ${typeParam})`;
  const [data, count] = await Promise.all([
    query(`SELECT id, customer_code, name, city, phone, default_term_days, customer_type
           FROM customers ${where('$4')} ORDER BY name, id LIMIT $2 OFFSET $3`,
    [search, filters.limit, (filters.page - 1) * filters.limit, type]),
    query(`SELECT count(*) AS total FROM customers ${where('$2')}`, [search, type]),
  ]);
  return ok(res, data.rows, { meta: pageMeta(filters, count.rows[0].total) });
}));

customerRoutes.get('/:id/receivables', ...customerLedgerHandlers);

customerRoutes.patch('/:id', canUseInvoices, asyncHandler(async (req, res) => {
  const id = requireUuid(req.params.id, 'Pelanggan');
  const b = validate(customerUpdate, req.body);
  if (b.phone === '') b.phone = null;
  const fields = ['customer_code', 'name', 'city', 'phone'].filter((k) => b[k] !== undefined);
  const sets = fields.map((k, i) => `${k} = $${i + 2}`).join(', ');
  let rows;
  try {
    ({ rows } = await query(
      `UPDATE customers SET ${sets}, updated_at = NOW() WHERE id = $1 AND is_active
       RETURNING id, customer_code, name, city, phone, default_term_days`,
      [id, ...fields.map((k) => b[k])],
    ));
  } catch (err) {
    if (err.code !== '23505') throw err;
    throw new ApiError(409, 'DUPLICATE_CODE', 'Kode pelanggan sudah dipakai.', [{ field: 'customer_code' }]);
  }
  if (!rows.length) throw new ApiError(404, 'NOT_FOUND', 'Pelanggan tidak ditemukan.');
  return ok(res, rows[0], { message: 'Data toko diperbarui' });
}));

customerRoutes.post('/', canUseInvoices, asyncHandler(async (req, res) => {
  const b = validate(customerCreate, req.body);
  const { rows } = await query(
    `INSERT INTO customers (customer_code, name, city, phone)
     VALUES ($1, $2, $3, $4) ON CONFLICT (customer_code) DO NOTHING
     RETURNING id, customer_code, name, city, phone, default_term_days`,
    [b.customer_code, b.name, b.city, b.phone || null],
  );
  if (!rows.length) throw new ApiError(409, 'DUPLICATE_CODE', 'Kode pelanggan sudah dipakai.');
  return ok(res, rows[0], { status: 201 });
}));
