import { Router } from 'express';
import Joi from 'joi';
import { requireRole } from '../../middleware/auth.js';
import { ROLES } from '../../roles.js';
import { ApiError, asyncHandler, ok, pageMeta } from '../../utils/http.js';
import { requireUuid, validate } from '../../utils/validate.js';
import {
  archiveItem,
  canArchive,
  getRetentionDays,
  listArchive,
  MAX_RETENTION_DAYS,
  purgeItem,
  restoreItem,
  setRetentionDays,
  TYPES,
} from './archive.service.js';

const typeSchema = Joi.string().valid(...Object.keys(TYPES));
const listSchema = Joi.object({
  page: Joi.number().integer().min(1).max(2147483647).default(1),
  limit: Joi.number().integer().min(1).max(100).default(25),
  type: typeSchema,
  search: Joi.string().trim().max(100).allow('').default(''),
});
const archiveSchema = Joi.object({
  reason: Joi.string().trim().min(3).max(200).required().label('Alasan'),
});
const settingsSchema = Joi.object({
  retention_days: Joi.number().integer().min(0).max(MAX_RETENTION_DAYS).required().label('Masa simpan arsip'),
});

const ownerOnly = requireRole(ROLES.OWNER_MANAGER);

function params(req) {
  const { value: type, error } = typeSchema.required().validate(req.params.type);
  if (error) throw new ApiError(400, 'VALIDATION_ERROR', 'Jenis arsip tidak dikenal.');
  return { type, id: requireUuid(req.params.id, TYPES[type].label) };
}

const archiveRoutes = Router();

archiveRoutes.get('/', ownerOnly, asyncHandler(async (req, res) => {
  const filters = validate(listSchema, req.query);
  const { items, total, retention_days } = await listArchive(filters);
  return ok(res, { items, retention_days }, { meta: pageMeta(filters, total) });
}));

archiveRoutes.get('/settings', ownerOnly, asyncHandler(async (_req, res) =>
  ok(res, { retention_days: await getRetentionDays(), max_retention_days: MAX_RETENTION_DAYS })));

archiveRoutes.put('/settings', ownerOnly, asyncHandler(async (req, res) => {
  const { retention_days } = validate(settingsSchema, req.body);
  return ok(res, await setRetentionDays(retention_days, req.user.id), { message: 'Masa simpan arsip disimpan' });
}));

// Arsipkan: hak akses per jenis (batch boleh oleh Produksi, lainnya Owner & Manajer).
archiveRoutes.post('/:type/:id', asyncHandler(async (req, res) => {
  const { type, id } = params(req);
  if (!canArchive(type, req.user.role)) throw new ApiError(403, 'FORBIDDEN', 'Anda tidak punya akses untuk mengarsipkan data ini.');
  const { reason } = validate(archiveSchema, req.body);
  const item = await archiveItem(type, id, { userId: req.user.id, reason });
  return ok(res, item, { message: `${TYPES[type].label} diarsipkan` });
}));

archiveRoutes.post('/:type/:id/restore', ownerOnly, asyncHandler(async (req, res) => {
  const { type, id } = params(req);
  const item = await restoreItem(type, id);
  return ok(res, item, { message: `${TYPES[type].label} dipulihkan` });
}));

archiveRoutes.delete('/:type/:id', ownerOnly, asyncHandler(async (req, res) => {
  const { type, id } = params(req);
  const item = await purgeItem(type, id);
  return ok(res, item, { message: `${TYPES[type].label} dihapus permanen` });
}));

export default archiveRoutes;
