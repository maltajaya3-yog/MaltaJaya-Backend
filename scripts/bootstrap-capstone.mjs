// Provision only the newly created Capstone database; all records are fictional.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import pg from 'pg';
import bcrypt from 'bcryptjs';

const url = new URL(process.env.DATABASE_URL);
const expectedHost = process.env.CAPSTONE_DATABASE_HOST?.trim();
if (!expectedHost || url.hostname !== expectedHost || url.pathname !== '/maltajaya_capstone' || url.hostname.includes('-pooler')) {
  throw new Error('Use the direct endpoint of the dedicated maltajaya_capstone database.');
}
if ((process.env.BOT_PASSWORD?.length ?? 0) < 16 || (process.env.JWT_SECRET?.length ?? 0) < 32) {
  throw new Error('Generate a unique BOT_PASSWORD and JWT_SECRET for Capstone.');
}
const client = new pg.Client({ connectionString: url.toString() });
await client.connect();
try {
  const { rows: [status] } = await client.query("SELECT current_database() AS name, to_regclass('public.users') AS users_table");
  if (status.name !== 'maltajaya_capstone') throw new Error('Unexpected DB name.');
  if (status.users_table) {
    const { rows: [existing] } = await client.query("SELECT count(*) AS count FROM users WHERE email NOT LIKE '%@capstone.example.test'");
    if (Number(existing.count) > 0) throw new Error('Database contains accounts outside the synthetic Capstone domain.');
  } else {
    await client.query(fs.readFileSync('database/schema.sql', 'utf8'));
  }
  for (const file of fs.readdirSync('database/migrations').filter((file) => file.endsWith('.sql')).sort()) {
    await client.query(fs.readFileSync(`database/migrations/${file}`, 'utf8'));
    console.log(`Applied ${file}`);
  }
} finally {
  await client.end();
}

for (const script of ['scripts/seed-users.js', 'scripts/seed-products.js']) {
  const result = spawnSync(process.execPath, [script], { stdio: 'inherit', env: { ...process.env, SEED_EMAIL_DOMAIN: 'capstone.example.test' } });
  if (result.status !== 0) throw new Error(`Seed failed: ${script}`);
}

const { query, pool, withTransaction } = await import('../src/db.js');
const { initializeStock } = await import('../src/modules/stock/stock.service.js');
const { createInvoice } = await import('../src/modules/invoices/invoices.service.js');

try {
  const { rows: [owner] } = await query("SELECT id, role FROM users WHERE email = 'owner.manager@capstone.example.test'");
  if (!owner) throw new Error('Capstone demo owner not found.');
  const botHash = await bcrypt.hash(process.env.BOT_PASSWORD, 12);
  await withTransaction(async (db) => {
    await db.query(`INSERT INTO users (username,email,password_hash,full_name,role)
      VALUES ('capstone-ai-reader','bot@capstone.example.test',$1,'AI Capstone Reader','produksi')
      ON CONFLICT (email) DO NOTHING`, [botHash]);
    await db.query(`INSERT INTO customers (customer_code,name,city,customer_type,default_term_days,notes)
      VALUES ('SYN-T01','Toko Contoh Alfa','Kota Demo','toko',14,'DATA SINTETIS'),
             ('SYN-T02','Toko Contoh Beta','Kota Demo','toko',30,'DATA SINTETIS'),
             ('SYN-T03','Toko Contoh Gamma','Kota Demo','toko',45,'DATA SINTETIS')
      ON CONFLICT (customer_code) DO NOTHING`);
    await db.query(`INSERT INTO employees (employee_code,full_name,employment_type,team_group,daily_rate,hourly_rate)
      VALUES ('SYN-E01','Perajin Cetak Demo','borongan','Cetak',0,0),
             ('SYN-E02','Perajin Cat Demo','borongan','Cat',0,0),
             ('SYN-E03','Perajin Prodo Demo','borongan','Prodo',0,0),
             ('SYN-E04','Petugas Rias Demo','harian','Rias',90000,11250),
             ('SYN-E05','Petugas Plastik Demo','harian','Plastik',85000,10625)
      ON CONFLICT (employee_code) DO NOTHING`);
    const { rows: [testProduct] } = await db.query(`INSERT INTO products (sku_code,name,main_category,size_label,variant_label,selling_price,piecework_rate)
      VALUES ('P-010','Patung Contoh Capstone','patung','30 cm','Fiberglass',120000,8000)
      ON CONFLICT (sku_code) DO NOTHING RETURNING id`);
    if (testProduct) await initializeStock(db,{ productId:testProduct.id,qty:10,reason:'Saldo awal sintetis Capstone',userId:owner.id });
    await db.query(`INSERT INTO cash_transactions (id,transaction_date,direction,category,description,amount,reference_type,created_by)
      VALUES ('10000000-0000-4000-8000-000000000001',CURRENT_DATE-10,'in','lainnya','Modal demo Capstone',500000,'manual',$1),
             ('10000000-0000-4000-8000-000000000002',CURRENT_DATE-5,'out','operasional','Bahan demo sintetis',100000,'manual',$1)
      ON CONFLICT (id) DO NOTHING`, [owner.id]);
  });

  const demoInvoices = [
    ['10000000-0000-4000-8000-000000000010','SYN-T01','P-001',2,35,'tempo',14],
    ['10000000-0000-4000-8000-000000000011','SYN-T02','S-001',3,8,'tempo',30],
    ['10000000-0000-4000-8000-000000000012','SYN-T03','P-003',1,4,'tunai',null],
  ];
  for (const [request_id, customerCode, sku, qty, daysAgo, payment_type, term_days] of demoInvoices) {
    const { rows: [existing] } = await query('SELECT id FROM sales_invoices WHERE id=$1', [request_id]);
    if (existing) continue;
    const { rows: [customer] } = await query('SELECT id FROM customers WHERE customer_code=$1', [customerCode]);
    const { rows: [product] } = await query('SELECT id FROM products WHERE sku_code=$1', [sku]);
    const invoice_date = new Date(Date.now() - daysAgo * 86400000).toISOString().slice(0,10);
    await createInvoice({ request_id, customer_id: customer.id, invoice_date, payment_type, term_days,
      shipping_cost: 0, shipping_courier:null, notes:'Data sintetis Capstone', items:[{product_id:product.id,qty}] }, owner);
  }
  const { rows: [counts] } = await query(`SELECT (SELECT count(*) FROM users) AS users,
    (SELECT count(*) FROM products) AS products, (SELECT count(*) FROM customers) AS customers,
    (SELECT count(*) FROM employees) AS employees, (SELECT count(*) FROM sales_invoices) AS invoices,
    (SELECT count(*) FROM cash_transactions) AS cash_entries`);
  console.log('Capstone synthetic seed counts:', JSON.stringify(counts));
} finally {
  await pool.end();
}
