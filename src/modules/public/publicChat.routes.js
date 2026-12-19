import { Router } from 'express';
import Joi from 'joi';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { ApiError, asyncHandler, ok } from '../../utils/http.js';
import { validate } from '../../utils/validate.js';
import { aiClient } from '../ai/ai.client.js';

// Chat katalog untuk pengunjung landing page (tanpa login). Browser memanggil endpoint ini,
// lalu backend meneruskannya ke FastAPI MaltaJaya-AI secara server-ke-server, sehingga
// browser tidak pernah memanggil layanan Gen AI secara langsung.

const chatSchema = Joi.object({
  query: Joi.string().trim().min(1).max(500).required().label('Pertanyaan'),
  history: Joi.array()
    .items(
      Joi.object({
        role: Joi.string().valid('user', 'assistant').required(),
        content: Joi.string().trim().min(1).max(4000).required(),
      }),
    )
    .max(12)
    .default([])
    .label('Riwayat chat'),
});

// Endpoint publik memanggil Gemini, jadi dibatasi per IP agar kuota tidak dihabiskan satu pengunjung.
const chatLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  // Di Vercel, req.ip bisa berupa IP proxy sehingga semua pengunjung berbagi satu kuota. Header
  // x-vercel-forwarded-for diisi ulang oleh Vercel (tidak bisa dipalsukan klien); di luar Vercel pakai req.ip.
  keyGenerator: (req) => ipKeyGenerator(String(req.headers['x-vercel-forwarded-for'] || req.ip).split(',')[0].trim()),
  handler: (_req, res) =>
    res.status(429).json({
      success: false,
      error: { code: 'TOO_MANY_REQUESTS', message: 'Terlalu banyak pertanyaan dalam waktu singkat. Coba lagi sebentar lagi.' },
    }),
});

const BUSY = 'Asisten sedang sibuk. Silakan coba lagi sebentar lagi atau hubungi admin lewat WhatsApp.';

const publicRoutes = Router();

publicRoutes.post('/chat', chatLimiter, asyncHandler(async (req, res) => {
  const body = validate(chatSchema, req.body);
  let result;
  try {
    result = await aiClient.publicChat(body);
  } catch (err) {
    // Pesan error klien AI ditujukan untuk staf (mis. "hubungi tim AI"); pengunjung cukup tahu asisten sedang sibuk.
    if (err instanceof ApiError) throw new ApiError(err.status, err.code, BUSY);
    throw err;
  }
  // Hanya kirim field yang dipakai widget.
  return ok(res, {
    answer: result?.answer ?? '',
    refused_out_of_context: Boolean(result?.refused_out_of_context),
    whatsapp_handoff_url: result?.whatsapp_handoff_url ?? null,
    needs_owner_escalation: Boolean(result?.escalation_analysis?.needs_owner_escalation),
  });
}));

export default publicRoutes;
