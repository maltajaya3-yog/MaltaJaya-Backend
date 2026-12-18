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
  listActivity,
  listArtisans,
  listBatches,
  listBatchEvents,
  listInspections,
} from './productionQc.service.js';
import {
  completeStageRework,
  getBatchStages,
  inspectStages,
  listCompletedStageBatches,
  listStageRework,
  STAGES,
} from './productionStages.service.js';

const router = Router();
// Pencatatan batch & perbaikan oleh Produksi, Owner & Manajer juga boleh (permintaan PIC). ACC QC tetap oleh QC.
const canRecordProduction = requireRole(ROLES.PRODUKSI, ROLES.OWNER_MANAGER);
const canCreateBatch = requireRole(ROLES.PRODUKSI, ROLES.OWNER_MANAGER, ROLES.INVENTORY);
const canViewInspections = requireRole(ROLES.QC, ROLES.OWNER_MANAGER);
const canInspect = requireRole(ROLES.QC, ROLES.OWNER_MANAGER);
// QC memilih perajin per proses, jadi QC juga boleh membaca daftar perajin borongan.
const canListArtisans = requireRole(ROLES.PRODUKSI, ROLES.OWNER_MANAGER, ROLES.QC);
// Riwayat aktivitas tampil di menu Produksi (Owner & Manajer, Inventory, Produksi).
const canViewActivity = requireRole(ROLES.OWNER_MANAGER, ROLES.INVENTORY, ROLES.PRODUKSI);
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
  // Perajin opsional: Produksi mengirim batch ke QC tanpa mencantumkan perajin borongan.
  employee_id: uuid.allow(null).default(null),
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
const stageInspectSchema = Joi.object({
  ...actionFields,
  entries: Joi.array().min(1).max(100).items(Joi.object({
    stage: Joi.string().valid(...STAGES).required().label('Proses'),
    employee_id: uuid.allow(null).default(null),
    passed_qty: quantity.default(0),
    rework_qty: quantity.default(0),
    notes: Joi.string().trim().max(500).allow('', null).default(null).label('Catatan perbaikan'),
  })).required().label('Hasil per proses'),
});
const stageReworkSchema = Joi.object({
  ...actionFields,
  stage: Joi.string().valid(...STAGES).required().label('Proses'),
  repaired_qty: quantity.min(1).required(),
});
const completedListSchema = Joi.object({ ...pagination, from: date.label('Tanggal awal'), to: date.label('Tanggal akhir') });
const ACTIVITY_KINDS = ['kebutuhan_diajukan', 'kebutuhan_dibatalkan', 'batch_dicatat', 'qc_diperiksa', 'perbaikan_dikirim', 'perbaikan_selesai'];
const activityListSchema = Joi.object({
  ...pagination,
  group: Joi.string().valid('batch', 'pengajuan').label('Kelompok aktivitas'),
  kind: Joi.string().valid(...ACTIVITY_KINDS).label('Jenis aktivitas'),
  from: date.label('Tanggal awal'),
  to: date.label('Tanggal akhir'),
});

router.get('/', requireRole(...ALL_ROLES), asyncHandler(async (req, res) => {
  const filters = validate(batchListSchema, req.query);
  const { items, total } = await listBatches(filters);
  return ok(res, items, { meta: pageMeta(filters, total) });
}));

router.post('/', canCreateBatch, asyncHandler(async (req, res) => {
  const batch = await createBatch(validate(batchCreateSchema, req.body), req.user.id);
  return ok(res, batch, { status: 201, message: 'Batch produksi dicatat' });
}));

router.get('/artisans', canListArtisans, asyncHandler(async (req, res) => {
  const filters = validate(Joi.object(pagination), req.query);
  const { items, total } = await listArtisans(filters);
  return ok(res, items, { meta: pageMeta(filters, total) });
}));

router.get('/stage-rework', canRecordProduction, asyncHandler(async (req, res) => ok(res, await listStageRework())));

router.get('/completed', canViewInspections, asyncHandler(async (req, res) => {
  const filters = validate(completedListSchema, req.query);
  if (filters.from && filters.to && filters.from > filters.to) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Tanggal awal tidak boleh setelah tanggal akhir.', [{ field: 'from' }]);
  }
  const { items, total } = await listCompletedStageBatches(filters);
  return ok(res, items, { meta: pageMeta(filters, total) });
}));

router.get('/activity', canViewActivity, asyncHandler(async (req, res) => {
  const filters = validate(activityListSchema, req.query);
  if (filters.from && filters.to && filters.from > filters.to) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Tanggal awal tidak boleh setelah tanggal akhir.', [{ field: 'from' }]);
  }
  const { items, total, summary } = await listActivity(filters);
  return ok(res, items, { meta: { ...pageMeta(filters, total), summary } });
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

router.get('/:id/stages', requireRole(...ALL_ROLES), asyncHandler(async (req, res) =>
  ok(res, await getBatchStages(requireUuid(req.params.id, 'Batch produksi')))));

router.post('/:id/stages/inspect', canInspect, asyncHandler(async (req, res) => {
  const id = requireUuid(req.params.id, 'Batch produksi');
  return ok(res, await inspectStages(id, validate(stageInspectSchema, req.body), req.user.id), { message: 'Hasil QC per proses dicatat' });
}));

router.post('/:id/stages/rework-complete', canRecordProduction, asyncHandler(async (req, res) => {
  const id = requireUuid(req.params.id, 'Batch produksi');
  return ok(res, await completeStageRework(id, validate(stageReworkSchema, req.body), req.user.id),
    { message: 'Unit perbaikan kembali ke antrean QC' });
}));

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
