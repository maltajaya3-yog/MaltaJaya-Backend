import { app } from './app.js';
import { config } from './config.js';
import { pool } from './db.js';
import { purgeExpired } from './modules/archive/archive.service.js';

const server = app.listen(config.port, () => {
  console.log(`[api] Maltajaya API berjalan di http://localhost:${config.port}/api/v1`);
});

// Hapus permanen arsip yang melewati masa simpan: saat server mulai, lalu tiap 6 jam.
async function runArchivePurge() {
  try {
    const removed = await purgeExpired();
    if (Object.keys(removed).length) console.log('[arsip] dihapus permanen:', removed);
  } catch (err) {
    console.error('[arsip] gagal menghapus arsip kedaluwarsa:', err.message);
  }
}
setTimeout(runArchivePurge, 10_000).unref();
setInterval(runArchivePurge, 6 * 60 * 60 * 1000).unref();

function shutdown(signal) {
  console.log(`[api] ${signal} diterima, menutup server...`);
  server.close(() => pool.end().finally(() => process.exit(0)));
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
