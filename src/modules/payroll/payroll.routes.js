import { Router } from 'express';
import Joi from 'joi';
import { requireRole } from '../../middleware/auth.js';
import { ROLES } from '../../roles.js';
import { ApiError, asyncHandler, ok } from '../../utils/http.js';
import { requireUuid, validate } from '../../utils/validate.js';
import { getPayrollPeriod, listPayrollPeriods, recordPayrollPayment } from './payroll.service.js';
import { createPayrollDraft, recalculatePayrollDraft, setCashAdvance } from './payrollDrafts.service.js';

const calendarDate = Joi.string().pattern(/^(?!0000)\d{4}-\d{2}-\d{2}$/).required();
const draftSchema = Joi.object({
  request_id: Joi.string().guid().lowercase().required(),
  start_date: calendarDate.label('Tanggal mulai'),
  end_date: calendarDate.label('Tanggal selesai'),
});

const paymentSchema = Joi.object({
  expected_net_total: Joi.number().integer().min(1).max(Number.MAX_SAFE_INTEGER).required().label('Total bersih'),
});

const cashAdvanceSchema = Joi.object({
  amount: Joi.number().integer().min(0).max(100_000_000).required().label('Bon'),
});

const payrollRoutes = Router();
payrollRoutes.use(requireRole(ROLES.OWNER_MANAGER));

payrollRoutes.get('/', asyncHandler(async (_req, res) => ok(res, await listPayrollPeriods())));
payrollRoutes.post('/', asyncHandler(async (req, res) => {
  const input = validate(draftSchema, req.body);
  const start = new Date(input.start_date + 'T00:00:00Z');
  const end = new Date(input.end_date + 'T00:00:00Z');
  const valid = Number.isFinite(start.getTime()) && Number.isFinite(end.getTime())
    && start.toISOString().slice(0, 10) === input.start_date && end.toISOString().slice(0, 10) === input.end_date;
  if (!valid || end.getTime() - start.getTime() !== 13 * 86400000) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Periode harus mencakup 14 hari kalender.');
  }
  // Minggu premi Studio Malta Sabtu–Jumat, jadi periode 14 hari selalu mulai Sabtu dan selesai Jumat.
  if (start.getUTCDay() !== 6) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Periode payroll harus mulai hari Sabtu.');
  }
  const { period, reused } = await createPayrollDraft(input, req.user.id);
  return ok(res, period, { status: reused ? 200 : 201, message: 'Draf payroll tersimpan' });
}));
payrollRoutes.patch('/:id/recalculate', asyncHandler(async (req, res) =>
  ok(res, await recalculatePayrollDraft(requireUuid(req.params.id, 'Periode payroll')),
    { message: 'Draf payroll dihitung ulang' })));
payrollRoutes.patch('/:id/items/:itemId/cash-advance', asyncHandler(async (req, res) => {
  const id = requireUuid(req.params.id, 'Periode payroll');
  const itemId = requireUuid(req.params.itemId, 'Slip');
  const { amount } = validate(cashAdvanceSchema, req.body);
  return ok(res, await setCashAdvance(id, itemId, amount), { message: 'Bon tersimpan' });
}));
payrollRoutes.get('/:id', asyncHandler(async (req, res) =>
  ok(res, await getPayrollPeriod(requireUuid(req.params.id, 'Periode payroll')))));
payrollRoutes.patch('/:id/finalize', asyncHandler(async (req, res) => {
  const id = requireUuid(req.params.id, 'Periode payroll');
  const { expected_net_total } = validate(paymentSchema, req.body);
  return ok(res, await recordPayrollPayment(id, expected_net_total, req.user.id),
    { message: 'Pembayaran payroll tercatat' });
}));

export default payrollRoutes;
