// Mengimpor katalog produk ASLI Maltajaya hasil data wrangling tim DS (KENAN.xlsx) ke tabel products.
//
//   npm run import:catalog -- <path>/master_produk_strict_valid.csv [--archive-samples] [--dry-run]
//
// - File CSV dibuat oleh MaltaJaya-DS: python scripts/wrangle_kenan.py --raw KENAN.xlsx
//   (folder data/ tidak di-commit karena berisi daftar harga UMKM).
// - Hanya produk berkode asli dan berharga valid (strict valid) yang diimpor.
// - Aman dijalankan ulang: kode yang sudah ada diperbarui nama/kategori/ukuran/harganya, stok TIDAK diubah.
// - Stok produk baru dibiarkan "belum diinisialisasi"; saldo awal diisi lewat menu Stok setelah stok opname.
// - --archive-samples mengarsipkan produk contoh dari seed:products (P-001.., S-001..) agar tidak tercampur.
// - --dry-run hanya membaca dan menghitung, tanpa menulis ke database.
import { readFileSync } from 'node:fs';
import pg from 'pg';

const SAMPLE_SKUS = ['P-001', 'P-002', 'P-003', 'P-004', 'P-005', 'P-006', 'P-007', 'P-008', 'P-009', 'S-001', 'S-002', 'S-003'];
const REQUIRED = ['kode', 'kategori', 'sub_kategori', 'nama_barang', 'ukuran_cm', 'harga_jual'];

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i += 1; } else if (ch === '"') quoted = false; else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field); field = '';
      if (row.some((v) => v !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  const [header, ...body] = rows;
  return body.map((r) => Object.fromEntries(header.map((h, idx) => [h.replace(/^﻿/, ''), r[idx] ?? ''])));
}

function sizeLabel(cm) {
  const n = Number(cm);
  if (!cm || !Number.isFinite(n) || n <= 0) return null;
  return `${Number.isInteger(n) ? n : n.toString().replace('.', ',')} cm`;
}

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const archiveSamples = args.includes('--archive-samples');
const dryRun = args.includes('--dry-run');
if (!file) {
  console.error('Pemakaian: npm run import:catalog -- <path>/master_produk_strict_valid.csv [--archive-samples] [--dry-run]');
  process.exit(1);
}

const records = parseCsv(readFileSync(file, 'utf8'));
const missing = REQUIRED.filter((c) => !(c in (records[0] ?? {})));
if (missing.length) throw new Error(`Kolom wajib tidak ada di CSV: ${missing.join(', ')}`);

const products = [];
const skipped = [];
const seen = new Set();
for (const r of records) {
  const sku = r.kode.trim().toUpperCase();
  const category = r.kategori.trim().toLowerCase();
  const price = Number(r.harga_jual);
  const reason = !sku ? 'kode kosong'
    : sku.startsWith('TMP-') || sku.includes('-DUP') ? 'kode sementara/duplikat'
    : !['patung', 'salib'].includes(category) ? `kategori ${r.kategori}`
    : !Number.isInteger(price) || price <= 0 ? 'harga tidak valid'
    : seen.has(sku) ? 'kode ganda di CSV' : null;
  if (reason) { skipped.push(`${sku || '(kosong)'}: ${reason}`); continue; }
  seen.add(sku);
  products.push({
    sku,
    name: r.nama_barang.trim().slice(0, 200),
    category,
    sub: r.sub_kategori.trim().slice(0, 100) || null,
    size: sizeLabel(r.ukuran_cm),
    price,
  });
}
console.log(`CSV: ${records.length} baris, siap diimpor ${products.length}, dilewati ${skipped.length}`);
skipped.slice(0, 10).forEach((s) => console.log(`  - ${s}`));

if (dryRun) {
  console.log('Dry run: tidak ada yang ditulis ke database.');
  process.exit(0);
}

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  await client.query('BEGIN');
  const { rows: [result] } = await client.query(
    `WITH input AS (
       SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[])
         AS t(sku_code, name, main_category, sub_category, size_label, selling_price)
     ), upserted AS (
       INSERT INTO products (sku_code, name, main_category, sub_category, size_label, selling_price)
       SELECT sku_code, name, main_category, sub_category, size_label, selling_price FROM input
       ON CONFLICT (sku_code) DO UPDATE
         SET name = EXCLUDED.name, main_category = EXCLUDED.main_category, sub_category = EXCLUDED.sub_category,
             size_label = EXCLUDED.size_label, selling_price = EXCLUDED.selling_price, updated_at = NOW()
       RETURNING (xmax = 0) AS inserted
     )
     SELECT COUNT(*) FILTER (WHERE inserted)::int AS inserted, COUNT(*) FILTER (WHERE NOT inserted)::int AS updated FROM upserted`,
    [
      products.map((p) => p.sku), products.map((p) => p.name), products.map((p) => p.category),
      products.map((p) => p.sub), products.map((p) => p.size), products.map((p) => p.price),
    ],
  );
  console.log(`Produk baru: ${result.inserted}, diperbarui: ${result.updated}`);

  if (archiveSamples) {
    const { rowCount } = await client.query(
      `UPDATE products SET is_active = FALSE, deleted_at = NOW(),
              delete_reason = 'Produk contoh (seed) diganti katalog asli KENAN', updated_at = NOW()
        WHERE sku_code = ANY($1::text[]) AND deleted_at IS NULL AND NOT (sku_code = ANY($2::text[]))`,
      [SAMPLE_SKUS, products.map((p) => p.sku)],
    );
    console.log(`Produk contoh diarsipkan: ${rowCount}`);
  }
  await client.query('COMMIT');
} catch (err) {
  await client.query('ROLLBACK');
  throw err;
} finally {
  await client.end();
}
