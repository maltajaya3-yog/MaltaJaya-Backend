import { Router } from 'express';
import Joi from 'joi';
import { requireRole } from '../../middleware/auth.js';
import { ROLES } from '../../roles.js';
import { ApiError, asyncHandler, ok } from '../../utils/http.js';
import { requireUuid, validate } from '../../utils/validate.js';
import { createManualCash, deleteManualCash, getCashMonths, getCashReport } from './cash.service.js';

const monthSchema = Joi.object({
  month: Joi.string().pattern(/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/).required().label('Bulan'),
});
const manualSchema = Joi.object({
  request_id: Joi.string().guid().lowercase().required(),
  transaction_date: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).required().label('Tanggal'),
  direction: Joi.string().valid('in', 'out').required(),
  category: Joi.string().when('direction', {
    is: 'in',
    then: Joi.valid('lainnya'),
    otherwise: Joi.valid('paket_cod', 'operasional', 'lainnya'),
  }).required(),
  description: Joi.string().trim().max(120).required().label('Uraian'),
  amount: Joi.number().integer().min(1).max(1000000000).required().label('Jumlah'),
});

const cashRoutes = Router();
cashRoutes.use(requireRole(ROLES.OWNER_MANAGER));

cashRoutes.get('/months', asyncHandler(async (_req, res) => ok(res, await getCashMonths())));

cashRoutes.get('/', asyncHandler(async (req, res) => {
  const { month } = validate(monthSchema, req.query);
  return ok(res, await getCashReport(month));
}));

cashRoutes.post('/', asyncHandler(async (req, res) => {
  const input = validate(manualSchema, req.body);
  const date = new Date(input.transaction_date + 'T00:00:00Z');
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Jakarta' }).format();
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== input.transaction_date
    || input.transaction_date.startsWith('0000') || input.transaction_date > today) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Tanggal harus valid dan tidak melewati hari ini.', [{ field: 'transaction_date' }]);
  }
  const { entry, reused } = await createManualCash(input, req.user.id);
  return ok(res, entry, { status: reused ? 200 : 201, message: 'Transaksi kas tercatat' });
}));

cashRoutes.delete('/:id', asyncHandler(async (req, res) =>
  ok(res, await deleteManualCash(requireUuid(req.params.id, 'Transaksi kas')), { message: 'Transaksi kas dihapus' })));

export default cashRoutes;
