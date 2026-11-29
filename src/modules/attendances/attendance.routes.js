import { Router } from 'express';
import Joi from 'joi';
import { requireRole } from '../../middleware/auth.js';
import { ROLES } from '../../roles.js';
import { asyncHandler, ok } from '../../utils/http.js';
import { requireUuid, validate } from '../../utils/validate.js';
import { correctAttendance, createAttendance, listActiveEmployees, listAttendance } from './attendance.service.js';

const date = Joi.string().pattern(/^(?!0000)\d{4}-\d{2}-\d{2}$/).custom((value, helpers) => {
  const parsed = new Date(value + 'T00:00:00Z');
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
    ? value : helpers.error('date.format');
}).required().label('Tanggal absensi');
const employeesSchema = Joi.object({ employment_type: Joi.string().valid('harian', 'borongan', 'prodo') });
const attendanceQuery = Joi.object({ date });
const attendanceFields = {
  work_day_credit: Joi.number().strict().precision(2).min(0).max(99.99).required().label('Kredit hari'),
  overtime_hours: Joi.number().strict().precision(2).min(0).max(999.99).required().label('Jam lembur'),
  late_minutes: Joi.number().integer().min(0).max(2147483647).required().label('Menit telat'),
  craft_bonus_eligible: Joi.boolean().required().label('Premi'),
  notes: Joi.string().trim().max(255).allow('', null).default(null).label('Catatan'),
};
const createSchema = Joi.object({
  ...attendanceFields,
  employee_id: Joi.string().guid().lowercase().required().label('Karyawan'),
  attendance_date: date,
});
const correctionSchema = Joi.object({
  ...attendanceFields,
  revision: Joi.number().integer().min(1).required(),
});
const manager = requireRole(ROLES.OWNER_MANAGER);

export const employeeLookupRoutes = Router();
employeeLookupRoutes.get('/', manager, asyncHandler(async (req, res) => {
  const { employment_type } = validate(employeesSchema, req.query);
  return ok(res, await listActiveEmployees(employment_type));
}));

export const attendanceRoutes = Router();
attendanceRoutes.use(manager);
attendanceRoutes.get('/', asyncHandler(async (req, res) => {
  const { date: selected } = validate(attendanceQuery, req.query);
  return ok(res, await listAttendance(selected));
}));
attendanceRoutes.post('/', asyncHandler(async (req, res) => {
  const input = validate(createSchema, req.body);
  const { entry, reused } = await createAttendance({ ...input, notes: input.notes || null }, req.user.id);
  return ok(res, entry, { status: reused ? 200 : 201, message: 'Absensi tersimpan' });
}));
attendanceRoutes.patch('/:id', asyncHandler(async (req, res) => {
  const id = requireUuid(req.params.id, 'Absensi');
  const input = validate(correctionSchema, req.body);
  return ok(res, await correctAttendance(id, { ...input, notes: input.notes || null }), { message: 'Absensi dikoreksi' });
}));
