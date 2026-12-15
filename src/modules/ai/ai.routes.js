import { Router } from 'express';
import Joi from 'joi';
import { requireRole } from '../../middleware/auth.js';
import { ACCESS, ROLES } from '../../roles.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { validate } from '../../utils/validate.js';
import { analyzeCatalog, createRiskRun, createSummary, getAiHealth, listRiskRuns, listSummaries } from './ai.service.js';

const listSchema = Joi.object({
  limit: Joi.number().integer().min(1).max(50).default(20),
});
const summarySchema = Joi.object({
  run_id: Joi.string().guid().lowercase().required().label('Hasil skor'),
});
const catalogSchema = Joi.object({
  nama_barang: Joi.string().trim().min(1).max(200).required().label('Nama barang'),
  kategori: Joi.string().trim().max(60).allow(null, '').label('Kategori'),
  sub_kategori: Joi.string().trim().max(100).allow(null, '').label('Sub kategori'),
  ukuran_cm: Joi.number().positive().max(10000).allow(null).label('Ukuran'),
  bahan_kayu: Joi.string().trim().max(60).allow(null, '').label('Bahan'),
  finishing_warna: Joi.string().trim().max(60).allow(null, '').label('Finishing'),
  is_set_paket: Joi.boolean().allow(null),
  is_kristen_tanpa_korpus: Joi.boolean().allow(null),
  is_batik: Joi.boolean().allow(null),
  input_price_idr: Joi.number().integer().min(0).max(1_000_000_000).allow(null).label('Harga'),
});

// Data kosong ('') dikirim sebagai null agar pipeline model memakai nilai default-nya.
const emptyToNull = (obj) => Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, v === '' ? null : v]));

const aiRoutes = Router();
const ownerOnly = requireRole(ROLES.OWNER_MANAGER);

aiRoutes.get('/health', ownerOnly, asyncHandler(async (_req, res) => ok(res, await getAiHealth())));

// Skor risiko & ringkasan berisi data keuangan per toko: hanya Owner & Manajer.
aiRoutes.get('/risk-runs', ownerOnly, asyncHandler(async (req, res) => {
  const { limit } = validate(listSchema, req.query);
  return ok(res, await listRiskRuns({ limit }));
}));

aiRoutes.post('/risk-runs', ownerOnly, asyncHandler(async (req, res) => {
  const run = await createRiskRun(req.user.id);
  return ok(res, run, { status: 201, message: `Skor risiko ${run.results.length} toko selesai dihitung.` });
}));

aiRoutes.get('/summaries', ownerOnly, asyncHandler(async (req, res) => {
  const { limit } = validate(listSchema, req.query);
  return ok(res, await listSummaries({ limit }));
}));

aiRoutes.post('/summaries', ownerOnly, asyncHandler(async (req, res) => {
  const { run_id: runId } = validate(summarySchema, req.body);
  return ok(res, await createSummary(runId, req.user.id), { status: 201, message: 'Ringkasan dibuat.' });
}));

// Audit harga katalog: untuk peran yang boleh melihat harga jual.
aiRoutes.post('/catalog-analyze', requireRole(...ACCESS.priceView), asyncHandler(async (req, res) => {
  const payload = emptyToNull(validate(catalogSchema, req.body));
  return ok(res, await analyzeCatalog(payload));
}));

export default aiRoutes;
