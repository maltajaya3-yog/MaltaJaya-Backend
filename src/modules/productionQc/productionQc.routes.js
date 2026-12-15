import { Router } from 'express';
import Joi from 'joi';
import { requireRole } from '../../middleware/auth.js';
import { ALL_ROLES, ROLES } from '../../roles.js';
import { ApiError, asyncHandler, ok, pageMeta } from '../../utils/http.js';
import { requireUuid, validate } from '../../utils/validate.js';
import {
  completeRework,
  createBatch,
  inspectBatch,
  listArtisans,
  listBatches,
  listBatchEvents,
  listInspections,
} from './productionQc.service.js';

const router = Router();
// Owner & Manajer hanya mengajukan kebutuhan produksi dan memantau; pencatatan batch oleh Produksi, ACC QC oleh QC.
const canRecordProduction = requireRole(ROLES.PRODUKSI);
const canViewInspections = requireRole(ROLES.QC, ROLES.OWNER_MANAGER);
const canInspect = requireRole(ROLES.QC);
const uuid = Joi.string().guid().lowercase();
const quantity = Joi.number().integer().min(0).max(2147483647);
const date = Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).custom((value, helpers) => {
  const parsed = new Date(value + 'T00:00:00Z');
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value || value.startsWith('0000')) {
    return helpers.message({ custom: '{#label} harus tanggal yang valid (YYYY-MM-DD).' });
  }
  return value;
});
const pagination = {
  page: Joi.number().integer().min(1).max(2147483647).default(1),
  limit: Joi.number().integer().min(1).max(100).default(25),
};
const actionFields = {
  request_id: uuid.required(),
  operation_date: date.required(),
  notes: Joi.string().trim().max(500).allow('', null).default(null),
};

const batchListSchema = Joi.object({ ...pagination, queue: Joi.string().valid('pending', 'rework') });
const inspectionListSchema = Joi.object({
  ...pagination,
  batch_id: uuid,
  from: date.label('Tanggal awal'),
  to: date.label('Tanggal akhir'),
});
const batchCreateSchema = Joi.object({
  product_id: uuid.required(),
  employee_id: uuid.required(),
  production_date: date.required(),
  produced_qty: quantity.min(1).required(),
  requirement_id: uuid.allow(null),
});
const inspectionSchema = Joi.object({
  ...actionFields,
  passed_qty: quantity.required(),
  rework_qty: quantity.required(),
  rejected_qty: quantity.required(),
});
const reworkSchema = Joi.object({ ...actionFields, repaired_qty: quantity.min(1).required() });

router.get('/', requireRole(...ALL_ROLES), asyncHandler(async (req, res) => {
  const filters = validate(batchListSchema, req.query);
  const { items, total } = await listBatches(filters);
  return ok(res, items, { meta: pageMeta(filters, total) });
}));

router.post('/', canRecordProduction, asyncHandler(async (req, res) => {
  const batch = await createBatch(validate(batchCreateSchema, req.body), req.user.id);
  return ok(res, batch, { status: 201, message: 'Batch produksi dicatat' });
}));

router.get('/artisans', canRecordProduction, asyncHandler(async (req, res) => {
  const filters = validate(Joi.object(pagination), req.query);
  const { items, total } = await listArtisans(filters);
  return ok(res, items, { meta: pageMeta(filters, total) });
}));

router.get('/inspections', canViewInspections, asyncHandler(async (req, res) => {
  const filters = validate(inspectionListSchema, req.query);
  if (filters.from && filters.to && filters.from > filters.to) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Tanggal awal tidak boleh setelah tanggal akhir.', [{ field: 'from' }]);
  }
  const { items, total, totals } = await listInspections(filters);
  return ok(res, items, { meta: { ...pageMeta(filters, total), totals } });
}));

router.get('/:id/events', canViewInspections, asyncHandler(async (req, res) =>
  ok(res, await listBatchEvents(requireUuid(req.params.id, 'Batch produksi')))));

router.patch('/:id/inspect', canInspect, asyncHandler(async (req, res) => {
  const id = requireUuid(req.params.id, 'Batch produksi');
  const input = validate(inspectionSchema, req.body);
  if (input.passed_qty + input.rework_qty + input.rejected_qty === 0) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Jumlah unit yang diperiksa minimal 1.');
  }
  return ok(res, await inspectBatch(id, input, req.user.id), { message: 'Inspeksi QC dicatat' });
}));

router.post('/:id/rework-complete', canRecordProduction, asyncHandler(async (req, res) => {
  const id = requireUuid(req.params.id, 'Batch produksi');
  const input = validate(reworkSchema, req.body);
  return ok(res, await completeRework(id, input, req.user.id), { message: 'Unit dikembalikan ke antrean QC' });
}));

export default router;
