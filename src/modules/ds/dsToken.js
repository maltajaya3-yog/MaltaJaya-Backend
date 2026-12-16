import jwt from 'jsonwebtoken';
import { config } from '../../config.js';
import { query } from '../../db.js';
import { ROLES } from '../../roles.js';
import { ApiError, asyncHandler } from '../../utils/http.js';

// Token khusus dasbor Data Science (Streamlit). Dasbor disematkan lewat iframe dan memanggil API
// dari server Streamlit, jadi token login pengguna tidak dikirim ke sana. Token ini hanya bisa
// membaca dataset /ds (audience berbeda), berumur pendek, dan ditolak oleh requireAuth.
export const DS_AUDIENCE = 'maltajaya-ds';
const DS_TOKEN_TTL_SECONDS = 60 * 60;

export function issueDsToken(userId) {
  const token = jwt.sign({}, config.jwtSecret, {
    subject: userId,
    audience: DS_AUDIENCE,
    expiresIn: DS_TOKEN_TTL_SECONDS,
    algorithm: 'HS256',
  });
  return { token, expires_in: DS_TOKEN_TTL_SECONDS };
}

/** Wajib token DS yang sah, dan pemiliknya masih aktif sebagai Owner & Manajer. */
export const requireDsToken = asyncHandler(async (req, _res, next) => {
  const [scheme, token] = (req.get('authorization') || '').split(' ');
  if (scheme !== 'Bearer' || !token) throw new ApiError(401, 'UNAUTHORIZED', 'Token dasbor wajib dikirim.');

  let payload;
  try {
    payload = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'], audience: DS_AUDIENCE });
  } catch {
    throw new ApiError(401, 'UNAUTHORIZED', 'Token dasbor tidak sah atau sudah kedaluwarsa. Muat ulang halaman.');
  }

  const { rows } = await query('SELECT id, role, is_active FROM users WHERE id = $1', [payload.sub]);
  const user = rows[0];
  if (!user || !user.is_active || user.role !== ROLES.OWNER_MANAGER) {
    throw new ApiError(403, 'FORBIDDEN', 'Dasbor data hanya untuk Owner & Manajer.');
  }
  req.user = { id: user.id, role: user.role };
  next();
});
