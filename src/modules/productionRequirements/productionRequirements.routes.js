// Endpoint /production-requirements — kebutuhan produksi.
// Inventory (dan Owner & Manajer) mengajukan; Produksi (atau Owner & Manajer) mengerjakannya lewat batch.

import { Router } from 'express';
import Joi from 'joi';
import { requireRole } from '../../middleware/auth.js';
import { ROLES } from '../../roles.js';
import { asyncHandler, ok, pageMeta } from '../../utils/http.js';
import { requireUuid, validate } from '../../utils/validate.js';
import { cancelRequirement, createRequirements, listRequirements } from './productionRequirements.service.js';

const { OWNER_MANAGER, INVENTORY, PRODUKSI } = ROLES;
const canView = requireRole(OWNER_MANAGER, INVENTORY, PRODUKSI);
const canRequest = requireRole(OWNER_MANAGER, INVENTORY);

const listSchema = Joi.object({
  status: Joi.string().valid('aktif', 'menunggu', 'diproses', 'selesai', 'dibatalkan'),
  page: Joi.number().integer().min(1).max(2147483647).default(1),
  limit: Joi.number().integer().min(1).max(100).default(25),
});

const itemSchema = Joi.object({
  product_id: Joi.string().guid().lowercase().required().label('Produk'),
  requested_qty: Joi.number().integer().min(1).max(10_000).required().label('Jumlah'),
  source: Joi.string().valid('manual', 'nota').default('manual'),
  reference_note: Joi.string().trim().max(200).allow('', null).default(null).label('Catatan'),
});

// Satu permintaan bisa berisi beberapa barang (mis. semua kekurangan dari satu nota).
const batchSchema = Joi.object({ items: Joi.array().items(itemSchema).min(1).max(50).required().label('Daftar barang') });

const cancelSchema = Joi.object({
  reason: Joi.string().trim().min(3).max(200).required().label('Alasan'),
});

const router = Router();

router.get('/', canView, asyncHandler(async (req, res) => {
  const filters = validate(listSchema, req.query);
  const { items, total } = await listRequirements(filters);
  return ok(res, items, { meta: pageMeta(filters, total) });
}));

router.post('/', canRequest, asyncHandler(async (req, res) => {
  const many = Array.isArray(req.body?.items);
  const items = many ? validate(batchSchema, req.body).items : [validate(itemSchema, req.body)];
  const created = await createRequirements(items, req.user.id);
  const message = created.length === 1 ? `Kebutuhan ${created[0].requirement_code} diajukan` : `${created.length} kebutuhan produksi diajukan`;
  return ok(res, many ? created : created[0], { status: 201, message });
}));

router.patch('/:id/cancel', canRequest, asyncHandler(async (req, res) => {
  const id = requireUuid(req.params.id, 'Kebutuhan produksi');
  const { reason } = validate(cancelSchema, req.body);
  const row = await cancelRequirement(id, reason, req.user.id);
  return ok(res, row, { message: `Kebutuhan ${row.requirement_code} dibatalkan` });
}));

export default router;
