import { Router } from 'express';
import Joi from 'joi';
import { requireRole } from '../../middleware/auth.js';
import { ROLES } from '../../roles.js';
import { asyncHandler, ok, pageMeta } from '../../utils/http.js';
import { requireUuid, validate } from '../../utils/validate.js';
import { getCustomerLedger, listCustomerBalances } from './receivables.service.js';
import { recordInvoicePayment } from './receivablePayments.service.js';

const canManageReceivables = requireRole(ROLES.OWNER_MANAGER);
const pagination = Joi.object({
  page: Joi.number().integer().min(1).max(2147483647).default(1),
  limit: Joi.number().integer().min(1).max(100).default(25),
});

const uuid = Joi.string().guid().lowercase();
const paymentSchema = Joi.object({
  invoice_id: uuid.required(),
  request_id: uuid.required(),
  entry_date: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).custom((value, helpers) => {
    const parsed = new Date(value + 'T00:00:00Z');
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value || value.startsWith('0000')) {
      return helpers.message({ custom: 'Tanggal pembayaran harus valid (YYYY-MM-DD).' });
    }
    return value;
  }).required(),
  amount: Joi.number().integer().min(1).max(Number.MAX_SAFE_INTEGER).required(),
  payment_method: Joi.string().valid('tunai', 'transfer_bca', 'transfer_lain', 'lainnya').required(),
  description: Joi.string().trim().max(120).allow('', null).default(null),
});

export const receivableRoutes = Router();

receivableRoutes.post('/payments', canManageReceivables, asyncHandler(async (req, res) => {
  const result = await recordInvoicePayment(validate(paymentSchema, req.body), req.user.id);
  return ok(res, result.payment, { status: result.reused ? 200 : 201, message: 'Pembayaran piutang tercatat' });
}));

receivableRoutes.get('/', canManageReceivables, asyncHandler(async (req, res) => {
  const filters = validate(pagination, req.query);
  const { items, total } = await listCustomerBalances(filters);
  return ok(res, items, { meta: pageMeta(filters, total) });
}));

export const customerLedgerHandlers = [
  canManageReceivables,
  asyncHandler(async (req, res) => ok(res, await getCustomerLedger(requireUuid(req.params.id, 'Pelanggan')))),
];
