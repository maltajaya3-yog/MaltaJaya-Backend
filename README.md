# MaltaJaya Backend

REST API `/api/v1` untuk Sistem Operasional Maltajaya (Express + PostgreSQL via `pg`).
Dokumen rancangan ada di [docs/](docs/) dan skema database di [database/schema.sql](database/schema.sql).

**Status:** API autentikasi, stok, pelanggan, nota, batch Produksi, inspeksi QC, buku piutang, cicilan nota tempo, buku kas bulanan, kebutuhan produksi, master karyawan, absensi harian, dan alur draf hingga pembayaran payroll tersedia. Modul lain mengikuti API contract.

## Deployment Capstone

Panduan reproduksi versi online A26-CS197 tersedia pada [Panduan Deployment Capstone](docs/deployment-capstone.md). Panduan mencakup referensi commit, konfigurasi FE/BE/AI/DS, database dan Blob khusus Capstone, provisioning data sintetis, hasil smoke test, serta pemisahan lingkungan operasional.

## Mulai Review Fullstack

Gunakan pasangan commit Frontend dan Backend pada PR review. Untuk mencoba dari clone bersih, mulai dari [Panduan Review Fullstack](docs/review-fullstack.md). Gunakan PostgreSQL uji lokal bernama `maltajaya_review_qa`, jalankan migrasi sampai `016`, lalu buat akun dan data sintetis dengan `npm run seed:users` dan `npm run seed:review`.

## Menjalankan secara lokal

Butuh Node.js 20+ dan Docker Desktop.

```bash
cp .env.example .env      # lalu isi POSTGRES_PASSWORD, DATABASE_URL, dan JWT_SECRET
npm ci
npm run db:up             # PostgreSQL 16 di Docker; schema.sql dijalankan otomatis saat pertama kali
npm run db:migrate        # terapkan database/migrations/*.sql (aman diulang)
npm run seed:users        # buat 1 akun per role (email + password acak)
npm run dev               # API di http://localhost:5000/api/v1
```

Opsional: `npm run seed:products` mengisi 12 produk contoh **sintetis** (aman dijalankan ulang).

**Katalog asli UMKM.** Untuk mengganti produk contoh dengan katalog asli hasil data wrangling KENAN.xlsx (±2.700
produk berkode asli dan berharga valid), buat dulu `master_produk_strict_valid.csv` di MaltaJaya-DS
(`python scripts/wrangle_kenan.py --raw KENAN.xlsx`), lalu jalankan:

```bash
npm run import:catalog -- ../MaltaJaya-DS/data/processed/master_produk_strict_valid.csv --dry-run           # cek dulu
npm run import:catalog -- ../MaltaJaya-DS/data/processed/master_produk_strict_valid.csv --archive-samples   # impor
```

Aman dijalankan ulang (kode yang sudah ada hanya diperbarui, stok tidak diubah). Stok produk baru berstatus
"belum diinisialisasi" dan diisi lewat menu Stok setelah stok opname. `--archive-samples` mengarsipkan produk
contoh `P-001`…`S-003`.

Kalau port 5432 sudah dipakai PostgreSQL lain, ganti `POSTGRES_PORT` (mis. `5433`) dan port di `DATABASE_URL`.

Untuk verifikasi Produksi–QC, siapkan database PostgreSQL uji lokal yang sudah dimigrasi, isi
`TEST_DATABASE_URL` dengan koneksinya, lalu jalankan `node scripts/verify-t07.js`.
Skrip memakai database dengan nama berakhiran `_qa` atau `_test` dan membuat data sintetis.

## Struktur kode

```
src/
  app.js, server.js        rakit Express, middleware global, daftar route
  config.js                semua environment variable dibaca di sini
  db.js                    pool PostgreSQL + withTransaction()
  roles.js                 matriks hak akses per role (ACCESS)
  middleware/              requireAuth, requireRole, error handler
  utils/                   format respons (ok, ApiError), validasi Joi berbahasa Indonesia
  modules/<nama>/
    <nama>.routes.js       handler tipis: validasi -> service -> respons
    <nama>.schemas.js      skema Joi
    <nama>.service.js      query database & aturan bisnis
database/
  schema.sql               skema lengkap (untuk database baru)
  migrations/NNN_*.sql     perubahan untuk database yang sudah ada (wajib idempotent)
scripts/                   migrate, seed
```

Menambah modul baru (mis. nota): buat `src/modules/invoices/` dengan pola yang sama, daftarkan di `src/app.js`,
dan tambahkan hak aksesnya di `src/roles.js`. **Perubahan stok wajib lewat `modules/stock/stock.service.js`**
(mengunci baris produk, memperbarui stok, dan mencatat `stock_movements` dalam satu transaksi).

Perubahan skema: ubah `schema.sql` **dan** tambahkan file migrasi baru, lalu `npm run db:migrate`.

## Akun login

Login memakai **email + password**. Semua ID data berupa **UUID acak**, bukan angka berurutan, sehingga endpoint
seperti `/products/:id` tidak bisa ditebak dengan `/products/1`, `/products/2`. Setiap endpoint tetap mengecek role,
karena UUID mencegah tebakan tapi bukan pengganti otorisasi.

`npm run seed:users` membuat `owner.manager@`, `inventory@`, `produksi@`, `qc@` dengan domain `SEED_EMAIL_DOMAIN`
(default `maltajaya.test`) dan menyimpan kredensial ke `seed-credentials.local.txt` (di-gitignore; jangan dibagikan).
Password di file itu dipakai lagi saat seed ulang. Buat ulang akun dengan `npm run seed:users -- --reset`.

| Role | Akses |
|---|---|
| `owner_manager` | Semua modul |
| `inventory` | Stok (kelola produk, foto, stok opname, riwayat mutasi), nota, toko, kebutuhan produksi |
| `produksi` | Lihat stok tanpa harga, kebutuhan produksi, catat batch, perbaikan |
| `qc` | Antrean dan riwayat QC |

## Endpoint yang sudah ada

| Method | Endpoint | Keterangan |
|---|---|---|
| `GET` | `/api/v1/health` | Status server dan koneksi database |
| `POST` | `/api/v1/auth/login` | `{ email, password }` → `{ access_token, expires_at, user }`. Salah → `401 INVALID_CREDENTIALS`. Maks. 10 gagal / 15 menit → `429` |
| `GET` | `/api/v1/auth/me` | Profil dari token (`Authorization: Bearer <token>`) |
| `POST` | `/api/v1/auth/logout` | Logout (token dihapus di client) |
| `GET` | `/api/v1/products` | Daftar produk aktif. Query `search`, `main_category`, `stock_status`, `page`, `limit` (maks. 500). Produksi tidak menerima `selling_price` & `piecework_rate` |
| `GET` | `/api/v1/products/lookup/:sku_code` | Cari produk dari kode (huruf besar/kecil sama) |
| `GET` | `/api/v1/products/:id` | Detail + 10 mutasi terakhir (mutasi hanya owner_manager & inventory) |
| `POST` | `/api/v1/products` | Tambah produk; `initial_qty` opsional (saldo awal dalam transaksi yang sama). Kode duplikat → `409 DUPLICATE_SKU` |
| `PATCH` | `/api/v1/products/:id` | Ubah data (bukan kode & stok). `piecework_rate` hanya owner_manager |
| `DELETE` | `/api/v1/products/:id` | Body `{ reason }` (wajib). Hapus = arsipkan (`is_active = false`) + catat `deleted_at`, `deleted_by`, `delete_reason`. Riwayat mutasi tetap ada, kode tidak bisa dipakai ulang |
| `GET` | `/api/v1/products/deleted` | Riwayat hapus (terbaru dulu): siapa, kapan, alasan, stok saat dihapus. Query `search`, `page`, `limit`. Role: owner_manager, inventory |
| `POST` | `/api/v1/products/:id/restore` | Pulihkan produk yang dihapus (stok kembali seperti saat dihapus) |
| `PUT` | `/api/v1/products/:id/image` | Upload foto (`multipart/form-data`, field `image`, JPG/PNG/WebP maks. 3 MB). Diproses ulang jadi WebP maks. 800 px, metadata dibuang |
| `DELETE` | `/api/v1/products/:id/image` | Hapus foto |
| `POST` | `/api/v1/products/:id/initialize-stock` | Verifikasi saldo awal sekali per produk |
| `POST` | `/api/v1/products/:id/adjust-stock` | `{ physical_qty, reason }` (stok opname) atau `{ adjustment_type, qty, reason }`. Stok tidak boleh minus |
| `GET` | `/api/v1/users` | Kelola akun (owner_manager). Query `role`, `status=active\|inactive\|all`, `search`, `page`, `limit`. `meta.role_counts` = jumlah akun per role |
| `POST` | `/api/v1/users` | `{ full_name, email, role, password }`. Password min. 8 karakter, berisi huruf & angka. Email duplikat → `409 DUPLICATE_EMAIL` |
| `PATCH` | `/api/v1/users/:id` | Ubah nama/email/role/status; isi `password` untuk reset. Tidak bisa menonaktifkan / mengubah role akun sendiri |
| `DELETE` | `/api/v1/users/:id` | Hapus permanen bila belum ada aktivitas; bila sudah (mis. pernah mencatat mutasi) akun dinonaktifkan (`mode: deactivated`). Tidak bisa menghapus akun sendiri; minimal 1 owner_manager aktif |
| `GET` | `/api/v1/stock-movements` | Riwayat mutasi. Query `product_id`, `sku_code`, `movement_type` (dipisah koma), `date_from`, `date_to`, `page`, `limit` |
| `GET` | `/api/v1/production-requirements` | Kebutuhan produksi (owner_manager, inventory, produksi). Query `status=aktif\|menunggu\|diproses\|selesai\|dibatalkan`, `page`, `limit`. Status dihitung dari batch tertaut: `selesai` bila jumlah lolos QC ≥ jumlah kebutuhan |
| `POST` | `/api/v1/production-requirements` | Ajukan kebutuhan (owner_manager, inventory): `{ product_id, requested_qty, source: manual\|nota, reference_note }` atau `{ items: [...] }` untuk beberapa barang sekaligus |
| `PATCH` | `/api/v1/production-requirements/:id/cancel` | `{ reason }`. Hanya bila belum ada batch yang dikerjakan |
| `POST` | `/api/v1/production-qc` | Catat batch; `requirement_id` opsional menautkan batch ke kebutuhan (produk harus sama, kebutuhan belum batal/terpenuhi) |
| `GET` | `/api/v1/employees` | Master karyawan (owner_manager). Query `employment_type`, `status=active\|inactive\|all` (default `active`), `search` |
| `POST` | `/api/v1/employees` | `{ employee_code, full_name, employment_type: harian\|borongan\|prodo, alias_name, team_group, daily_rate, hourly_rate }`. Kode duplikat → `409 DUPLICATE_CODE` |
| `PATCH` | `/api/v1/employees/:id` | Ubah data atau `is_active`. Jenis pekerja tidak bisa diubah bila sudah ada riwayat absensi/produksi/payroll → `409 EMPLOYEE_IN_USE` |

Foto disajikan di `GET /uploads/products/<uuid>.webp`. Folder `uploads/` disimpan di disk lokal; di hosting tanpa
disk permanen (mis. Render free tier) foto perlu dipindah ke object storage.

## Perintah lain

```bash
npm run db:down     # matikan container (data tetap)
npm run db:reset    # hapus data, buat ulang database dari schema.sql
```
