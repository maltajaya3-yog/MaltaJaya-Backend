import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const url = new URL(process.env.DATABASE_URL ?? '');
if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    || !/_(qa|test)$/.test(url.pathname) || process.env.NODE_ENV === 'production') {
  throw new Error('Seed review hanya untuk database uji lokal berakhiran _qa atau _test.');
}

// Jalankan katalog yang juga dipakai verifikasi T05–T06.
const seedCatalog = fileURLToPath(new URL('./seed-t05-t06.js', import.meta.url));
const result = spawnSync(process.execPath, [seedCatalog], { stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) throw new Error('Seed katalog gagal.');

const { pool, withTransaction } = await import('../src/db.js');
const { initializeStock } = await import('../src/modules/stock/stock.service.js');

try {
  await withTransaction(async (client) => {
    const { rows: [owner] } = await client.query(
      "SELECT id FROM users WHERE role = 'owner_manager' AND is_active ORDER BY created_at, id LIMIT 1",
    );
    if (!owner) throw new Error('Jalankan seed akun terlebih dahulu.');
    await client.query(
      `INSERT INTO employees (employee_code, full_name, employment_type, daily_rate)
       VALUES ('DEMO-REV-H01', 'Karyawan Harian Review', 'harian', 120000),
              ('DEMO-REV-B01', 'Perajin Review', 'borongan', 0)
       ON CONFLICT (employee_code) DO NOTHING`,
    );
    await client.query(
      `INSERT INTO customers (customer_code, name, city, default_term_days)
       VALUES ('DEMO-REV-TOKO', 'Toko Tempo Review', 'Bantul', 30)
       ON CONFLICT (customer_code) DO NOTHING`,
    );
    const { rows: [product] } = await client.query(
      `INSERT INTO products (sku_code, name, main_category, selling_price, piecework_rate)
       VALUES ('DEMO REV QC', 'Patung Uji Kebutuhan Produksi', 'patung', 120000, 20000)
       ON CONFLICT (sku_code) DO NOTHING RETURNING id`,
    );
    if (product) {
      await initializeStock(client, { productId: product.id, qty: 1, reason: 'Saldo awal review sintetis', userId: owner.id });
    }
  });
  console.log('Data sintetis review tersedia.');
} finally {
  await pool.end();
}
