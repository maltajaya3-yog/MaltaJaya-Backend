import { Router } from 'express';
import Joi from 'joi';
import { asyncHandler, ok } from '../../utils/http.js';
import { validate } from '../../utils/validate.js';
import { DS_DATASET_KEYS, getDsDataset } from './ds.service.js';
import { requireDsToken } from './dsToken.js';

// Dipanggil server Streamlit (repo MaltaJaya-DS), bukan browser. Akses lewat token dari
// POST /analytics/ds-token, bukan token login.
const dsRoutes = Router();
dsRoutes.use(requireDsToken);

const paramsSchema = Joi.object({
  key: Joi.string().valid(...DS_DATASET_KEYS).required().label('Dataset'),
});

dsRoutes.get('/datasets', (_req, res) => ok(res, DS_DATASET_KEYS));

dsRoutes.get('/datasets/:key', asyncHandler(async (req, res) => {
  const { key } = validate(paramsSchema, req.params);
  const rows = await getDsDataset(key);
  return ok(res, { dataset: key, generated_at: new Date().toISOString(), rows });
}));

export default dsRoutes;
