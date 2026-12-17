// Endpoint /employees — master karyawan (borongan: Cetak/Prodo/Cat, harian: Rias/Plastik — bagian disimpan di team_group). Hanya Owner & Manajer.
// GET / tanpa parameter tetap mengembalikan karyawan aktif (dipakai halaman Absensi).

import { Router } from 'express';
import Joi from 'joi';
import { requireRole } from '../../middleware/auth.js';
import { ROLES } from '../../roles.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { requireUuid, validate } from '../../utils/validate.js';
import { createEmployee, listEmployees, updateEmployee } from './employees.service.js';

// Jenis 'prodo' terpisah sudah dihapus; perajin prodo = borongan dengan bagian Prodo.
const TYPES = ['harian', 'borongan'];
const rate = (label) => Joi.number().integer().min(0).max(100_000_000).label(label);

const listSchema = Joi.object({
  employment_type: Joi.string().valid(...TYPES),
  status: Joi.string().valid('active', 'inactive', 'all').default('active'),
  search: Joi.string().trim().max(100).allow(''),
});

const fields = {
  employee_code: Joi.string().trim().uppercase().pattern(/^[A-Z0-9._-]{2,32}$/).label('Kode karyawan')
    .messages({ 'string.pattern.base': 'Kode karyawan 2–32 karakter: huruf, angka, titik, strip, atau garis bawah.' }),
  full_name: Joi.string().trim().min(2).max(120).label('Nama lengkap'),
  alias_name: Joi.string().trim().max(120).allow('', null).label('Nama panggilan'),
  employment_type: Joi.string().valid(...TYPES).label('Jenis pekerja'),
  team_group: Joi.string().trim().max(50).allow('', null).label('Kelompok'),
  daily_rate: rate('Tarif harian'),
  hourly_rate: rate('Tarif lembur per jam'),
  craft_bonus_rate: rate('Premi per hari'),
};

const createSchema = Joi.object({
  ...fields,
  employee_code: fields.employee_code.required(),
  full_name: fields.full_name.required(),
  employment_type: fields.employment_type.required(),
  daily_rate: fields.daily_rate.default(0),
  craft_bonus_rate: fields.craft_bonus_rate.default(10_000),
});

const updateSchema = Joi.object({ ...fields, is_active: Joi.boolean().label('Status aktif') }).min(1);

const router = Router();
router.use(requireRole(ROLES.OWNER_MANAGER));

router.get('/', asyncHandler(async (req, res) => {
  const { search, ...filters } = validate(listSchema, req.query);
  return ok(res, await listEmployees({ ...filters, search: search || null }));
}));

router.post('/', asyncHandler(async (req, res) => {
  const row = await createEmployee(validate(createSchema, req.body));
  return ok(res, row, { status: 201, message: `Karyawan ${row.full_name} ditambahkan` });
}));

router.patch('/:id', asyncHandler(async (req, res) => {
  const id = requireUuid(req.params.id, 'Karyawan');
  const row = await updateEmployee(id, validate(updateSchema, req.body));
  return ok(res, row, { message: `Data ${row.full_name} diperbarui` });
}));

export default router;
