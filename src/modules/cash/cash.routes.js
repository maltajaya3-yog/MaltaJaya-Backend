import { Router } from 'express';
import Joi from 'joi';
import { requireRole } from '../../middleware/auth.js';
import { ROLES } from '../../roles.js';
import { ApiError, asyncHandler, ok } from '../../utils/http.js';
import { requireUuid, validate } from '../../utils/validate.js';
import {
  createCashCategory,
  createManualCash,
  deleteCashCategory,
  deleteManualCash,
  getCashMonths,
  getCashReport,
  listCashCategories,
  updateManualCash,
} from './cash.service.js';

const isoDate = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).custom((value, helpers) => {
  const parsed = new Date(value + 'T00:00:00Z');
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value || value.startsWith('0000')) {
    return helpers.message({ custom: '{{#label}} harus tanggal yang valid (YYYY-MM-DD).' });
  }
  return value;
});
const reportSchema = Joi.object({
  month: Joi.string().pattern(/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/).label('Bulan'),
  from: isoDate.label('Dari tanggal'),
  to: isoDate.label('Sampai tanggal'),
}).oxor('month', 'from').oxor('month', 'to');

function lastDayOfMonth(month) {
  const [y, m] = month.split('-').map(Number);
  return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
}
const manualSchema = Joi.object({
  request_id: Joi.string().guid().lowercase().required(),
  transaction_date: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).required().label('Tanggal'),
  direction: Joi.string().valid('in', 'out').required(),
  // Bawaan atau kategori buatan ('kat_...'); kecocokan dengan arah dicek di service.
  category: Joi.string().max(40).required().label('Kategori'),
  description: Joi.string().trim().max(120).required().label('Uraian'),
  amount: Joi.number().integer().min(1).max(1000000000).required().label('Jumlah'),
});

const categorySchema = Joi.object({
  direction: Joi.string().valid('in', 'out').required(),
  label: Joi.string().trim().min(2).max(60).required().label('Nama kategori'),
});

const cashRoutes = Router();
cashRoutes.use(requireRole(ROLES.OWNER_MANAGER));

cashRoutes.get('/categories', asyncHandler(async (_req, res) => ok(res, await listCashCategories())));

cashRoutes.post('/categories', asyncHandler(async (req, res) => {
  const input = validate(categorySchema, req.body);
  return ok(res, await createCashCategory(input, req.user.id), { status: 201, message: 'Kategori ditambahkan' });
}));

cashRoutes.delete('/categories/:code', asyncHandler(async (req, res) => {
  const code = String(req.params.code);
  if (!/^kat_[a-z0-9]+$/.test(code)) throw new ApiError(400, 'VALIDATION_ERROR', 'Kategori bawaan tidak bisa dihapus.');
  return ok(res, await deleteCashCategory(code), { message: 'Kategori dihapus' });
}));

cashRoutes.get('/months', asyncHandler(async (_req, res) => ok(res, await getCashMonths())));

cashRoutes.get('/', asyncHandler(async (req, res) => {
  const { month, from, to } = validate(reportSchema, req.query);
  if (month) return ok(res, await getCashReport({ from: month + '-01', to: lastDayOfMonth(month) }));
  if (from && to && from > to) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Tanggal awal tidak boleh setelah tanggal akhir.', [{ field: 'from' }]);
  }
  return ok(res, await getCashReport({ from: from ?? null, to: to ?? null }));
}));

function assertCashDate(value) {
  const date = new Date(value + 'T00:00:00Z');
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta' }).format();
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value
    || value.startsWith('0000') || value > today) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Tanggal harus valid dan tidak melewati hari ini.', [{ field: 'transaction_date' }]);
  }
}

cashRoutes.post('/', asyncHandler(async (req, res) => {
  const input = validate(manualSchema, req.body);
  assertCashDate(input.transaction_date);
  const { entry, reused } = await createManualCash(input, req.user.id);
  return ok(res, entry, { status: reused ? 200 : 201, message: 'Transaksi kas tercatat' });
}));

cashRoutes.put('/:id', asyncHandler(async (req, res) => {
  const id = requireUuid(req.params.id, 'Transaksi kas');
  const input = validate(manualSchema.fork(['request_id'], (schema) => schema.forbidden()), req.body);
  assertCashDate(input.transaction_date);
  return ok(res, await updateManualCash(id, input), { message: 'Transaksi kas diperbarui' });
}));

cashRoutes.delete('/:id', asyncHandler(async (req, res) =>
  ok(res, await deleteManualCash(requireUuid(req.params.id, 'Transaksi kas')), { message: 'Transaksi kas dihapus' })));

export default cashRoutes;
