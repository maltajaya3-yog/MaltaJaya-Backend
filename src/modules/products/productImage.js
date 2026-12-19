// Upload foto produk: diterima di memori (multer), lalu diproses ulang dengan sharp menjadi WebP.
// Proses ulang ini memastikan file benar-benar gambar, membuang metadata (EXIF/GPS), dan
// menyeragamkan ukuran. Nama file selalu UUID baru, tidak pernah memakai nama dari pengguna.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import multer from 'multer';
import sharp from 'sharp';
import { del, get, put } from '@vercel/blob';
import { config } from '../../config.js';
import { ApiError } from '../../utils/http.js';

export const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const ALLOWED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const SUBDIR = 'products';
const BLOB_PREFIX = 'blob:';
const PRODUCT_PATH = /^products\/[0-9a-f-]{36}\.webp$/;

export function isBlobProductImage(imagePath) {
  return typeof imagePath === 'string' && imagePath.startsWith(BLOB_PREFIX) && PRODUCT_PATH.test(imagePath.slice(BLOB_PREFIX.length));
}

export function productImageUrl(productId, imagePath) {
  if (!imagePath) return null;
  if (isBlobProductImage(imagePath)) {
    return `${config.publicUrl}/api/v1/products/${productId}/image?v=${encodeURIComponent(imagePath.slice(BLOB_PREFIX.length))}`;
  }
  return `${config.publicUrl}/uploads/${imagePath}`;
}

/** Middleware multer: satu file di field `image`, maks. 3 MB, hanya JPG/PNG/WebP. */
export const uploadProductImage = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES, files: 1, fields: 5 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_TYPES.has(file.mimetype)) return cb(null, true);
    return cb(new ApiError(400, 'VALIDATION_ERROR', 'Foto harus berformat JPG, PNG, atau WebP.', [{ field: 'image' }]));
  },
}).single('image');

/** Proses & simpan foto. Prefix blob: menandai objek di private Blob Store. */
export async function saveProductImage(buffer) {
  let output;
  try {
    output = await sharp(buffer, { limitInputPixels: 40_000_000 })
      .rotate() // ikuti orientasi kamera HP, lalu metadata dibuang saat encode ulang
      .resize(800, 800, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 })
      .toBuffer();
  } catch {
    throw new ApiError(400, 'VALIDATION_ERROR', 'File tidak bisa dibaca sebagai gambar.', [{ field: 'image' }]);
  }
  const relPath = `${SUBDIR}/${crypto.randomUUID()}.webp`;
  if (config.productImageStorage === 'blob') {
    const blob = await put(relPath, output, { access: 'private', contentType: 'image/webp', addRandomSuffix: false });
    return `${BLOB_PREFIX}${blob.pathname}`;
  }
  await fs.mkdir(path.join(config.uploadDir, SUBDIR), { recursive: true });
  await fs.writeFile(path.join(config.uploadDir, relPath), output, { flag: 'wx' });
  return relPath;
}

/** Baca foto privat melalui API setelah role dan produk diverifikasi. */
export async function readBlobProductImage(imagePath) {
  if (!isBlobProductImage(imagePath)) throw new ApiError(404, 'NOT_FOUND', 'Foto produk tidak ditemukan.');
  const result = await get(imagePath.slice(BLOB_PREFIX.length), { access: 'private' });
  if (result?.statusCode !== 200 || !result.stream) throw new ApiError(404, 'NOT_FOUND', 'Foto produk tidak ditemukan.');
  return Buffer.from(await new Response(result.stream).arrayBuffer());
}

/** Hapus file foto lama setelah referensi database berhasil diperbarui. */
export async function deleteProductImage(relPath) {
  if (!relPath) return;
  if (isBlobProductImage(relPath)) {
    await del(relPath.slice(BLOB_PREFIX.length));
    return;
  }
  const full = path.resolve(config.uploadDir, relPath);
  if (!full.startsWith(path.join(config.uploadDir, SUBDIR) + path.sep)) return;
  await fs.rm(full, { force: true });
}

/** Gagal membersihkan file tidak boleh mengubah hasil transaksi yang sudah selesai. */
export async function cleanupProductImage(relPath) {
  try {
    await deleteProductImage(relPath);
  } catch {
    console.warn('[products] Pembersihan foto tertunda:', relPath);
  }
}
