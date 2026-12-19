import { config } from '../../config.js';
import { ApiError } from '../../utils/http.js';

// Klien HTTP ke layanan FastAPI MaltaJaya-AI (server-ke-server). Browser tidak pernah memanggil
// layanan ini langsung, jadi alamatnya tidak perlu publik dan data mentah mitra tetap di backend.

const UNAVAILABLE = 'Layanan AI tidak dapat dihubungi. Pastikan server FastAPI MaltaJaya-AI berjalan, lalu coba lagi.';

async function request(method, path, body, timeoutMs = config.aiTimeoutMs) {
  let res;
  try {
    res = await fetch(`${config.aiServiceUrl}${path}`, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(config.aiApiKey ? { 'X-API-Key': config.aiApiKey } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError';
    throw new ApiError(503, 'AI_UNAVAILABLE', timedOut ? 'Layanan AI terlalu lama merespons. Coba lagi sebentar lagi.' : UNAVAILABLE);
  }

  const data = await res.json().catch(() => null);
  if (res.ok) return data;

  // 503 dari FastAPI = artefak model belum dimuat/dilatih.
  if (res.status === 503) {
    throw new ApiError(503, 'AI_MODEL_NOT_READY', 'Model AI belum siap di server AI. Hubungi tim AI untuk melatih/memuat model.');
  }
  // 401 = AI_API_KEY di backend tidak sama dengan INTERNAL_API_KEY di layanan AI; ini salah konfigurasi server.
  if (res.status === 401) {
    console.error('[ai] Ditolak layanan AI: periksa AI_API_KEY (backend) dan INTERNAL_API_KEY (AI).');
    throw new ApiError(502, 'AI_AUTH_FAILED', 'Layanan AI menolak koneksi dari server. Hubungi admin.');
  }
  // 422 = data yang kita kirim tidak lolos validasi kontrak fitur; ini bug di sisi backend.
  console.error(`[ai] ${method} ${path} -> ${res.status}`, JSON.stringify(data?.detail ?? data));
  throw new ApiError(502, 'AI_BAD_RESPONSE', 'Layanan AI menolak permintaan. Coba lagi atau hubungi admin.');
}

export const aiClient = {
  health: () => request('GET', '/health'),
  /** features: 8 fitur kontrak T02 (lihat ai.features.js). */
  riskPredict: (customerRef, features) => request('POST', '/ai/v1/risk-predict', { customer_ref: customerRef, features }),
  catalogAnalyze: (payload) => request('POST', '/ai/v1/catalog-analyze', payload),
  /** context: angka agregat saja (tanpa nama toko). Gemini bisa lebih lambat, jadi batas waktunya lebih longgar. */
  narrativeSummary: (context) => request('POST', '/ai/v1/narrative-summary', context, Math.max(config.aiTimeoutMs, 20_000)),
  /** Chat katalog publik (widget landing page). Memakai Gemini, jadi batas waktunya sama longgarnya dengan ringkasan. */
  publicChat: (payload) => request('POST', '/ai/v1/public/chat', payload, Math.max(config.aiTimeoutMs, 20_000)),
};
