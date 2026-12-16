import { Router } from 'express';
import Joi from 'joi';
import { requireRole } from '../../middleware/auth.js';
import { ROLES } from '../../roles.js';
import { asyncHandler, ok, pageMeta } from '../../utils/http.js';
import { validate } from '../../utils/validate.js';
import { getSummary, listCollectionPriority } from './analytics.service.js';
import { issueDsToken } from '../ds/dsToken.js';

const summarySchema = Joi.object({
  months: Joi.number().integer().valid(3, 6, 12).default(6).label('Rentang bulan'),
  top: Joi.number().integer().min(1).max(20).default(6).label('Jumlah produk teratas'),
});
const pagination = Joi.object({
  page: Joi.number().integer().min(1).max(2147483647).default(1),
  limit: Joi.number().integer().min(1).max(100).default(10),
});

// Dasbor berisi data keuangan, jadi hanya untuk Owner & Manajer.
const analyticsRoutes = Router();
analyticsRoutes.use(requireRole(ROLES.OWNER_MANAGER));

analyticsRoutes.get('/summary', asyncHandler(async (req, res) => {
  const { months, top } = validate(summarySchema, req.query);
  return ok(res, await getSummary({ months, topLimit: top }));
}));

analyticsRoutes.get('/collection-priority', asyncHandler(async (req, res) => {
  const filters = validate(pagination, req.query);
  const { items, total } = await listCollectionPriority(filters);
  return ok(res, items, { meta: pageMeta(filters, total) });
}));

// Token berumur pendek untuk dasbor Data Science (Streamlit) yang disematkan di Beranda & Analisis.
analyticsRoutes.post('/ds-token', (req, res) => ok(res, issueDsToken(req.user.id)));

export default analyticsRoutes;
