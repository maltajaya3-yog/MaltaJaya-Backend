# Deliverable T02-D02 — Kontrak REST API `/api/v1` & Integrasi FastAPI/Streamlit (v1.0)

> **Status Dokumen:** Draf **v1.0** disusun oleh **Dwi Yoanda Febriarsa (PIC T02 & Integrasi)** pada **21 November 2026**. Seluruh *field*, tipe data, dan aturan validasi selaras dengan [schema.sql](../database/schema.sql) (**T02-D03 v1.1**).  
> **Spesifikasi OpenAPI 3.0.3 (Siap Import Postman/Swagger):** [openapi-v1.yaml](./openapi-v1.yaml).  
> Seluruh contoh payload di bawah menggunakan **data sintetis** (tidak memuat data riil Maltajaya).

---

## 1. Standar Global API Express (`/api/v1`)

### Base URL & Autentikasi
- **Base Path:** `/api/v1`
- **Content-Type:** `application/json`
- **Autentikasi:** `Authorization: Bearer <jwt_access_token>` pada semua endpoint kecuali `GET /health` dan `POST /auth/login`.
- **Role yang Berlaku:** `inventory` | `produksi` | `qc` | `owner_manager`
- **Aturan *Field-Stripping* Privasi:** Untuk role `produksi` dan `qc`, backend **wajib menghapus field `selling_price` dan `piecework_rate`** dari seluruh respons `/products` sebelum dikirim ke client (bukan sekadar disembunyikan di frontend).

### Format Response Envelope Standar
**Sukses (`200 OK`, `201 Created`):**
```json
{
  "success": true,
  "message": "Data berhasil dimuat",
  "data": {},
  "meta": {
    "page": 1,
    "limit": 20,
    "total": 120,
    "total_pages": 6
  }
}
```

**Error (`400`, `401`, `403`, `404`, `409`, `422`, `503`):**
```json
{
  "success": false,
  "error": {
    "code": "INSUFFICIENT_STOCK",
    "message": "Stok tidak mencukupi untuk produk SYN-MTT-30B (tersedia: 3, diminta: 5).",
    "details": [
      {
        "field": "items[0].qty",
        "sku_code": "SYN-MTT-30B",
        "available_stock": 3,
        "requested_qty": 5
      }
    ]
  }
}
```

### Kode Error Bisnis Baku (Untuk Notifikasi UI yang Jelas)
| HTTP | `error.code` | Kondisi Pemicu |
| :---: | :--- | :--- |
| `400` | `VALIDATION_ERROR` | Payload gagal validasi Joi (field kosong, tipe salah, angka negatif). |
| `401` | `UNAUTHORIZED` | Token JWT hilang, tidak valid, atau kedaluwarsa. |
| `403` | `FORBIDDEN` | Role pengguna tidak berwenang mengakses endpoint/aksi ini. |
| `404` | `NOT_FOUND` | Resource (`id` / `sku_code`) tidak ditemukan. |
| `409` | `DUPLICATE_SKU` / `DUPLICATE_CODE` | `sku_code`, `customer_code`, atau `username` sudah terdaftar. |
| `422` | `PRICE_UNVERIFIED` | Produk memiliki `selling_price = null`; konfirmasi nota ditolak. |
| `422` | `STOCK_UNINITIALIZED` | Saldo awal produk belum diverifikasi saat konfirmasi nota atau saat inspeksi akan menambah stok. |
| `422` | `INSUFFICIENT_STOCK` | Jumlah pesanan melebihi `current_stock`. |
| `422` | `QC_QTY_EXCEEDS_AVAILABLE` | Jumlah yang diperiksa melebihi antrean QC, atau jumlah yang dikembalikan melebihi unit yang sedang diperbaiki. |
| `409` | `REQUEST_CONFLICT` | ID permintaan sudah dipakai untuk aksi atau isi permintaan yang berbeda. |
| `409` | `INVALID_STATUS_TRANSITION` | Aksi tidak diizinkan pada status transaksi saat ini. |
| `503` | `AI_SERVICE_UNAVAILABLE` | Layanan FastAPI *timeout* / *cold start* / tidak terjangkau (frontend tampilkan pesan ramah, pencatatan utama tetap normal). |

---

## 2. Daftar Endpoint Inti Express (`/api/v1`)

### A. System, Auth & Users (`T03` — PIC: Dwi)
| Method | Endpoint | Role | Keterangan |
| :---: | :--- | :--- | :--- |
| `GET` | `/health` | Publik | Cek status server & koneksi PostgreSQL (digunakan *keep-alive* sebelum demo). |
| `POST` | `/auth/login` | Publik | Login dengan `{ username, password }` → kembalikan `{ access_token, user }`. |
| `GET` | `/auth/me` | Semua | Ambil profil & role user yang sedang login. |
| `POST` | `/auth/change-password` | Semua | Ubah kata sandi akun sendiri (validasi password lama). |
| `GET` | `/users` | `owner_manager` | Daftar seluruh akun pengguna. |
| `POST` | `/users` | `owner_manager` | Buat akun pengguna baru (`bcrypt` hash, opsional link `employee_id`). |
| `PATCH` | `/users/:id` | `owner_manager` | Ubah role, nama, atau status `is_active` pengguna. |

---

### B. Produk & Mutasi Stok (`T05` — PIC: Dwi)
| Method | Endpoint | Role | Keterangan |
| :---: | :--- | :--- | :--- |
| `GET` | `/products` | Semua | Daftar produk berpaginasi. Query: `?search=&main_category=&sub_category=&stock_status=uninitialized|empty|available&page=1&limit=25`. *(`produksi`/`qc` tanpa `selling_price`).* |
| `GET` | `/products/lookup/:sku_code` | Semua | **Instant lookup untuk Auto-Fill Nota A4.** Backend menormalisasi `UPPER(TRIM(sku_code))` sebelum query. |
| `GET` | `/products/:id` | Semua | Detail 1 produk + 10 mutasi terakhir. |
| `POST` | `/products` | `inventory`, `owner_manager` | Tambah produk baru. Joi menormalisasi `sku_code` (`UPPER/TRIM`). `selling_price` boleh `null` jika belum terverifikasi. |
| `PATCH` | `/products/:id` | `inventory`, `owner_manager` | Ubah data produk. *(Hanya `owner_manager` yang boleh mengubah `selling_price` & `piecework_rate`.)* |
| `GET` | `/products/:id/image` | `inventory`, `produksi`, `owner_manager` | Foto WebP dari private Blob Store (respons biner, autentikasi Bearer). Foto produk terarsip hanya untuk role yang boleh melihat riwayat. |
| `PUT` | `/products/:id/image` | `inventory`, `owner_manager` | Unggah atau ganti foto (multipart field `image`, JPG/PNG/WebP maksimal 3 MB). Backend mengubah foto menjadi WebP maksimal 800 × 800 dan menyimpan referensinya. |
| `DELETE` | `/products/:id/image` | `inventory`, `owner_manager` | Hapus referensi foto dan bersihkan objek lama. |
| `POST` | `/products/:id/initialize-stock` | `inventory`, `owner_manager` | **Verifikasi saldo awal fisik** (berlaku termasuk jika `initial_qty = 0`). Mengisi `stock_initialized_at = NOW()` dan mencatat `stock_movements ('initial_stock')` bila `qty > 0`. |
| `POST` | `/products/:id/adjust-stock` | `inventory`, `owner_manager` | Koreksi stok manual (`adjustment_in` / `adjustment_out`) dengan `reason` wajib diisi (mis. barang rusak/retur/selisih opname). Ditolak jika stok belum diinisialisasi atau hasil < 0. |
| `GET` | `/stock-movements` | `qc`, `inventory`, `owner_manager` | Riwayat mutasi stok berpaginasi. Query: `?product_id=&movement_type=&date_from=&date_to=&page=1&limit=25`. |

**Contoh `POST /api/v1/products/:id/initialize-stock`:**
```json
{
  "initial_qty": 12,
  "reason": "Hasil cek fisik saldo awal rak patung [SINTETIS]"
}
```

---

### C. Nota Penjualan A4 (`T06` — PIC: Dwi)
| Method | Endpoint | Role | Keterangan |
| :---: | :--- | :--- | :--- |
| `GET` | `/invoices` | `inventory`, `owner_manager` | Daftar nota berpaginasi. Query: `?customer_id=&payment_type=&status=&date_from=&date_to=&search=`. |
| `GET` | `/invoices/:id` | `inventory`, `owner_manager` | Detail lengkap nota beserta `customer`, `items` (nilai *snapshot*), `print_count`, dan metadata untuk render cetak A4. |
| `POST` | `/invoices` | `inventory`, `owner_manager` | Buat nota baru (`status`: `draft` atau langsung `confirmed`). Jika `confirmed`, langsung menjalankan transaksi atomik potong stok + buat entri piutang/kas. `payment_type: tempo` hanya untuk pelanggan `customer_type = toko`; selain itu `422 TEMPO_NOT_ALLOWED`. |
| `POST` | `/invoices/:id/confirm` | `inventory`, `owner_manager` | Konfirmasi nota dari `draft` → `confirmed` (potong stok atomik + kunci *snapshot* harga). |
| `POST` | `/invoices/:id/print` | `inventory`, `owner_manager` | Mencatat aksi cetak A4 (`print_count += 1`). **Idempoten: tidak pernah memotong stok lagi.** |
| `POST` | `/invoices/:id/void` | `owner_manager` | Membatalkan nota `confirmed` (`void_reason` wajib). Mengembalikan stok (`invoice_void_in`) dan mencatat penyesuaian di piutang/kas. |

**Contoh Request `POST /api/v1/invoices`:**
```json
{
  "invoice_date": "2026-11-21",
  "customer_id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  "payment_type": "tempo",
  "shipping_cost": 150000,
  "shipping_courier": "EKSPEDISI CONTOH",
  "status": "confirmed",
  "notes": "Pengiriman tahap 1 [SINTETIS]",
  "items": [
    { "product_id": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d", "qty": 4 },
    { "product_id": "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", "qty": 2 }
  ]
}
```
> **Validasi Server-Side Wajib saat `status = "confirmed"`:**
> 1. Kunci baris `products` dengan `FOR UPDATE`.
> 2. Tolak dengan `422 PRICE_UNVERIFIED` jika ada item dengan `selling_price IS NULL`.
> 3. Tolak dengan `422 STOCK_UNINITIALIZED` jika ada item dengan `stock_initialized_at IS NULL`.
> 4. Tolak dengan `422 INSUFFICIENT_STOCK` jika `qty > current_stock` (kembalikan daftar item yang kurang agar UI bisa menampilkan peringatan spesifik).
> 5. Hitung `subtotal`, `total_amount`, dan `due_date` (`invoice_date + customer.default_term_days` bila `tempo`) sepenuhnya di server.

---

### D. Pelanggan & Buku Besar Piutang (`T08` — PIC: Dwi)
| Method | Endpoint | Role | Keterangan |
| :---: | :--- | :--- | :--- |
| `GET` | `/customers` | `inventory`, `owner_manager` | Daftar pelanggan aktif untuk membuat nota. Query `search`, `page`, dan `limit`. |
| `POST` | `/customers` | `inventory`, `owner_manager` | Tambah pelanggan baru (`customer_code` unik, mis. `TK-SYN-001`). |
| `PATCH` | `/customers/:id` | `inventory`, `owner_manager` | Ubah profil/termin tempo pelanggan. |
| `GET` | `/receivables` | `owner_manager` | Ringkasan saldo buku piutang per pelanggan, jumlah nota terbuka, nilai lewat jatuh tempo, dan jatuh tempo tertua. Berpaginasi dengan `page` dan `limit`. |
| `GET` | `/customers/:id/receivables` | `owner_manager` | Profil pelanggan, ringkasan saldo dari buku piutang, daftar entri debit dan kredit beserta saldo berjalan, serta daftar nota tempo terbuka. |
| `POST` | `/receivables/payments` | `owner_manager` | Catat cicilan atau pelunasan satu nota tempo. Kredit piutang dan `cash_transactions ('pelunasan_piutang')` disimpan dalam satu transaksi. |
| `POST` | `/receivables/entries` | `owner_manager` | Tambah entri piutang manual (`ongkir` susulan atau `penyesuaian`). |

**Contoh Request `POST /api/v1/receivables/payments`:**
```json
{
  "request_id": "cc7c126c-8509-4cdb-93f4-1deefd82623f",
  "invoice_id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  "entry_date": "2026-11-21",
  "amount": 150000,
  "payment_method": "transfer_bca",
  "description": "Cicilan piutang [SINTETIS]"
}
```

Respons `201` mengembalikan bukti pembayaran beserta `cash_transaction_id`. Pengiriman ulang oleh akun yang sama dengan `request_id` dan data yang sama mengembalikan bukti tersebut dengan `200`. Pemakaian ulang ID untuk data berbeda menghasilkan `409`. Nominal di atas sisa tagihan menghasilkan `422`.

---

### E. Produksi/QC, Payroll & Kas (`T07`, `T09`, `T10` — Koordinasi Arif & Khairunnisa)
| Method | Endpoint | Role | Keterangan |
| :---: | :--- | :--- | :--- |
| `GET` | `/production-qc` | `produksi`, `qc`, `inventory`, `owner_manager` | Daftar batch berpaginasi. Filter `?queue=pending` untuk unit menunggu QC dan `?queue=rework` untuk unit dalam perbaikan. |
| `POST` | `/production-qc` | `produksi` | Buat batch dari `product_id`, `employee_id`, `production_date`, dan `produced_qty`. Produk dan perajin borongan harus aktif. Server menetapkan kode batch dan status awal `pending`. |
| `GET` | `/production-qc/artisans` | `produksi` | Daftar perajin borongan aktif untuk pemilih batch. Respons berisi ID, kode, dan nama perajin. |
| `GET` | `/production-qc/inspections` | `qc`, `owner_manager` | Riwayat inspeksi berpaginasi. Filter opsional `?batch_id=<uuid>`. |
| `PATCH` | `/production-qc/:id/inspect` | `qc` | Catat satu inspeksi dari unit yang sedang menunggu QC. Hanya unit lolos pada inspeksi ini yang menambah stok. |
| `POST` | `/production-qc/:id/rework-complete` | `produksi` | Kembalikan unit yang selesai diperbaiki ke antrean QC pada batch yang sama. |
| `GET` | `/employees` | `owner_manager` | Daftar karyawan aktif dari master. Gunakan `employment_type=harian` untuk pemilih absensi. |
| `POST` / `PATCH` | `/employees` | `owner_manager` | Tambah dan ubah master karyawan. `PATCH` boleh memindah `employment_type` (mis. harian ↔ borongan) bila tidak ada slip di payroll yang belum dibayar, absensi atau unit lolos QC di luar periode yang sudah dibayar, dan batch yang masih menunggu QC atau dalam perbaikan. Jika belum memenuhi, respons `409 EMPLOYEE_IN_USE` dengan alasannya. |
| `GET` | `/attendances?date=YYYY-MM-DD` | `owner_manager` | Daftar absensi karyawan harian dan status kunci tanggal. |
| `POST` | `/attendances` | `owner_manager` | Simpan satu catatan per karyawan harian aktif per tanggal. Kirim kredit hari, jam lembur, menit telat, dan penanda premi. Permintaan identik mengembalikan catatan yang sama. |
| `PATCH` | `/attendances/:id` | `owner_manager` | Koreksi nilai absensi menggunakan `revision` terbaru. Koreksi dan pencatatan baru ditolak pada periode yang sudah dibayar. |
| `GET` | `/payrolls` | `owner_manager` | Daftar periode payroll yang tersimpan. |
| `POST` | `/payrolls` | `owner_manager` | Simpan draf untuk 14 hari yang sudah berakhir, mulai Sabtu (`start_date`) sampai Jumat (`end_date`). Kirim `request_id`. Slip harian: pokok = kredit hari × tarif harian; lembur = jam × `hourly_rate`; potongan telat = menit × `hourly_rate` ÷ 60; premi dihitung per minggu Sabtu–Jumat = hari dicentang premi × `craft_bonus_rate` (default Rp10.000), hangus seminggu itu bila ada telat (1 menit pun) atau tidak masuk penuh di hari kerja (absen, izin, atau kredit hari di bawah kredit yang dipakai kebanyakan pekerja hari itu, jadi setengah hari dari studio tidak menghanguskan); rincian per minggu ada di `source_details.premi_weeks`. Borongan memakai jumlah lolos per inspeksi dan tarif produk saat draf dihitung. Sumber dan tarif disimpan pada slip. Draf ditahan jika tarif belum diisi atau potongan telat melebihi gaji kotor. |
| `GET` | `/payrolls/:id` | `owner_manager` | Slip gaji bersih, total periode, dan bukti kas jika pembayaran sudah dicatat. |
| `PATCH` | `/payrolls/:id/recalculate` | `owner_manager` | Segarkan slip dari sumber untuk draf yang dihasilkan sistem. Bon yang sudah diisi tetap terbawa. |
| `PATCH` | `/payrolls/:id/items/:itemId/cash-advance` | `owner_manager` | Isi bon (kasbon) pada slip draf: `{ amount }`, 0 untuk mengosongkan. Maksimal gaji setelah potongan lain; gaji bersih ikut berkurang. Ditolak setelah periode dibayar. |
| `PATCH` | `/payrolls/:id/finalize` | `owner_manager` | Setelah periode berakhir dan gaji dibayarkan, konfirmasi `expected_net_total` dari rekap. Dalam satu transaksi, status menjadi `paid` dan satu pengeluaran agregat `gaji_payroll` dicatat dengan tanggal hari ini di Jakarta. Perubahan sumber pada slip hasil generator harus direkap ulang sebelum pencatatan kas. Pengiriman ulang dengan nominal yang sama mengembalikan bukti kas yang sama. |
| `GET` | `/cash-transactions/months` | `owner_manager` | Daftar bulan dari bulan berjalan di Jakarta sampai bulan transaksi pertama. |
| `GET` | `/cash-transactions?month=YYYY-MM` | `owner_manager` | Saldo awal, jumlah pemasukan dan pengeluaran, saldo akhir, serta transaksi dengan saldo berjalan. Cicilan tampil sebagai kategori `pelunasan_piutang`. |
| `POST` | `/cash-transactions` | `owner_manager` | Catat transaksi manual dengan `request_id`, `transaction_date`, `direction`, `category`, `description`, dan `amount`. Pengiriman ulang data yang sama mengembalikan entri yang sama. |
| `DELETE` | `/cash-transactions/:id` | `owner_manager` | Hapus transaksi manual. Transaksi otomatis dari nota, piutang, dan payroll dilindungi. |
| `GET` | `/cash-transactions/summary` | `owner_manager` | Rencana T10 untuk ringkasan lintas bulan dari `v_monthly_cash_summary`. |

#### Kontrak batch dan inspeksi T07

- Respons batch memuat ID, kode, dan nama produk, identitas perajin, serta `produced_qty`, `pending_qc_qty`, `passed_qty`, `rework_qty`, dan `rejected_qty`. Keempat jumlah hasil dan antrean selalu berjumlah `produced_qty`. Daftar inspeksi juga memuat kode batch, nama produk, perajin, dan pemeriksa.
- `PATCH /production-qc/:id/inspect` menerima `request_id` (UUID), `operation_date`, `passed_qty`, `rework_qty`, `rejected_qty`, dan `notes` opsional. Jumlah pada payload berlaku untuk pemeriksaan ini. Total harus positif dan paling banyak sebesar `pending_qc_qty`. Inspeksi boleh memproses sebagian antrean.
- `POST /production-qc/:id/rework-complete` menerima `request_id`, `operation_date`, `repaired_qty`, dan `notes` opsional. Jumlah harus positif dan paling banyak sebesar `rework_qty`. Aksi ini memindahkan unit dari perbaikan ke antrean QC tanpa membuat mutasi stok.
- Kedua aksi mengembalikan `200` dengan `data.batch` (saldo batch setelah aksi) dan `data.event` (catatan aksi). Jika ID dan isi permintaan yang sama dikirim ulang untuk aksi yang sama pada batch tersebut, API mengembalikan hasil awal. Isi atau aksi berbeda dengan ID yang sama mengembalikan `409 REQUEST_CONFLICT`. Pengguna tetap harus berwenang pada setiap request.
- Referensi `stock_movements` memakai `reference_type = 'production_qc'` dan `reference_id = event.id`. Hanya inspeksi dengan `passed_qty > 0` yang mencatat `qc_in`. Pemeriksaan, perubahan saldo batch, dan mutasi stok disimpan dalam satu transaksi.
- Skenario uji dengan saldo awal **7** dan batch **10**: inspeksi **8 lolos + 2 perbaikan** menghasilkan saldo **15**. Produksi mengembalikan **2** unit ke antrean, saldo tetap **15**. Inspeksi kedua meloloskan **2**, saldo menjadi **17**. Ulangi masing-masing aksi dengan ID semula dan pastikan riwayat tetap berisi dua mutasi, **+8** dan **+2**.

---

## 3. Kontrak Integrasi Backend Express ↔ FastAPI AI Service (`T13` & `T14` — Naufal, Robbi, Dwi)

```mermaid
sequenceDiagram
    participant FE as React Frontend (Owner/Manajer)
    participant BE as Express API (/api/v1/ai)
    participant DB as PostgreSQL (Neon)
    participant AI as FastAPI AI Service (Render)
    participant LLM as Proprietary LLM API (mis. Gemini)

    FE->>BE: POST /api/v1/ai/receivable-risk/:customer_id
    BE->>DB: Ambil fitur agregat piutang pelanggan (TANPA nama/PII)
    BE->>AI: POST /ai/v1/risk-predict (Header: X-Internal-API-Key, Timeout: 20s)
    AI-->>BE: { risk_score, risk_label, predicted_late, model_name }
    BE->>DB: Simpan ke ai_risk_predictions
    BE-->>FE: 200 OK (Skor risiko + faktor utama)

    FE->>BE: POST /api/v1/ai/narrative-summary
    BE->>DB: Agregasi skor risiko & ringkasan piutang (disamarkan: Pelanggan #1, #2...)
    BE->>AI: POST /ai/v1/narrative-summary (Header: X-Internal-API-Key, Timeout: 25s)
    AI->>LLM: Prompt terstruktur + few-shot (hanya data agregat/anonim)
    alt LLM Sukses
        LLM-->>AI: Narasi Bahasa Indonesia
        AI-->>BE: { summary_text, provider: "gemini_api", is_fallback: false }
    else Kuota Habis / Error API
        AI-->>BE: { summary_text: "<narasi template>", provider: "template_fallback", is_fallback: true }
    end
    BE->>DB: Simpan ke ai_narrative_summaries
    BE-->>FE: 200 OK (Tampilkan narasi + badge bila fallback)
```

> **Aturan Privasi Integrasi AI (Sesuai Project Plan `[S1]`):**
> - Frontend **TIDAK PERNAH** memanggil FastAPI atau API proprietary secara langsung; seluruh panggilan lewat backend Express.
> - Express **wajib menyamarkan identitas pelanggan** menjadi token anonim (`"CUST-ANON-01"`) sebelum mengirim konteks ke FastAPI/LLM, sehingga nama toko asli, alamat, dan nomor telepon tidak pernah keluar ke API pihak ketiga.
> - Pengiriman data riil agregat ke API proprietary tetap menunggu persetujuan PIC (selama belum ada izin, gunakan data sintetis dengan `is_synthetic_data: true`).

### Endpoint di Express (Dipanggil Frontend — Role: `owner_manager`)
| Method | Endpoint Express | Keterangan |
| :---: | :--- | :--- |
| `GET` | `/api/v1/ai/health` | Status layanan FastAPI dan model yang termuat. |
| `POST` | `/api/v1/ai/risk-runs` | Hitung 8 fitur piutang tempo per toko, kirim ke `/ai/v1/risk-predict` dengan ID anonim, simpan satu run (`RR-0001`) beserta prediksi ke `ai_risk_runs` / `ai_risk_predictions`. |
| `GET` | `/api/v1/ai/risk-runs` | Riwayat run skor risiko beserta hasil per toko (`?limit=20`, maks. 50). |
| `POST` | `/api/v1/ai/summaries` | Ringkasan naratif untuk satu run (`{ run_id }`). Sementara memakai templat backend dari angka agregat (`is_fallback: true`) sampai endpoint LLM tersedia. |
| `GET` | `/api/v1/ai/summaries` | Riwayat ringkasan naratif tersimpan. |
| `POST` | `/api/v1/ai/catalog-analyze` | Role `owner_manager`, `inventory`. Teruskan data barang ke `/ai/v1/catalog-analyze` untuk estimasi harga wajar. |

### Endpoint publik di Express (Widget chat landing page — tanpa login)
| Method | Endpoint Express | Keterangan |
| :---: | :--- | :--- |
| `POST` | `/api/v1/public/chat` | Body `{ query (1–500 karakter), history? (maks. 12 giliran { role: user\|assistant, content }) }`. Diteruskan ke FastAPI `/ai/v1/public/chat` dengan `X-API-Key`. Respons `data`: `answer`, `refused_out_of_context`, `whatsapp_handoff_url`, `needs_owner_escalation`. Dibatasi 20 permintaan/menit per IP (`429 TOO_MANY_REQUESTS`); layanan AI tidak tersedia → `503`. |

> Draf awal (`/ai/receivable-risk/:customer_id`, `/ai/narrative-summary`) diganti oleh endpoint run di atas. FastAPI tidak tersedia → `503 AI_UNAVAILABLE`; model belum dimuat → `503 AI_MODEL_NOT_READY`.

### Kontrak Endpoint FastAPI (Dibangun Naufal & Robbi — `T13`)
Keamanan antar-layanan: Header `X-Internal-API-Key: <SHARED_SECRET>` (disimpan di environment variable Render).

**1. `GET /ai/v1/health`**
```json
{
  "status": "ok",
  "model_loaded": true,
  "active_model": "random_forest_v1"
}
```

**2. `POST /ai/v1/risk-predict`** *(Draf fitur — untuk dikonfirmasi Naufal & Robbi setelah `T12`)*
- **Request (dari Express):**
```json
{
  "customer_ref": "CUST-ANON-01",
  "is_synthetic_data": true,
  "features": {
    "default_term_days": 60,
    "current_balance": 2470000,
    "total_debit_6m": 11200000,
    "total_credit_6m": 8730000,
    "payment_ratio": 0.7795,
    "avg_days_to_pay": 66.0,
    "open_bon_count": 2,
    "days_since_last_payment": 15
  }
}
```
- **Response (`200 OK`):**
```json
{
  "customer_ref": "CUST-ANON-01",
  "model_name": "random_forest_v1",
  "model_version": "1.0.0",
  "risk_score": 0.7420,
  "risk_label": "tinggi",
  "predicted_late": true,
  "top_factors": [
    "Rata-rata lama pelunasan (66 hari) melebihi termin 60 hari",
    "Terdapat 2 tagihan bon terbuka dengan sisa saldo tinggi"
  ]
}
```

**3. `POST /ai/v1/narrative-summary`**
- **Request (dari Express — agregat/disamarkan):**
```json
{
  "summary_scope": "overall_receivables",
  "period_label": "November 2026",
  "is_synthetic_data": true,
  "metrics": {
    "total_outstanding_receivables": 48500000,
    "total_customers_with_balance": 18,
    "high_risk_count": 4,
    "medium_risk_count": 6,
    "low_risk_count": 8
  },
  "top_risk_items": [
    { "customer_ref": "Mitra-A", "balance": 6500000, "risk_score": 0.82, "risk_label": "tinggi" },
    { "customer_ref": "Mitra-B", "balance": 4200000, "risk_score": 0.74, "risk_label": "tinggi" }
  ]
}
```
- **Response (`200 OK`):**
```json
{
  "provider": "gemini_api",
  "is_fallback": false,
  "summary_text": "Ringkasan [Data Sintetis]: Total piutang berjalan sebesar Rp48.500.000 pada 18 mitra. Terdapat 4 mitra berisiko keterlambatan tinggi yang disarankan menjadi prioritas penagihan, dipimpin Mitra-A dan Mitra-B. Hasil ini bersifat pendukung dan tidak menggantikan verifikasi pencatatan utama."
}
```

---

## 4. Kontrak Integrasi Dasbor Data Science / Streamlit (`T11` & `T14` — Ezra & Dwi)

1. **Mode Integrasi di Aplikasi Web (`T14`):**
   - Halaman `/dashboard` di React menampilkan **Kartu Ringkasan KPI Native** yang mengambil data langsung dari endpoint Express `GET /api/v1/analytics/overview` (cepat, tidak terkena *sleep* Streamlit), **didampingi tab/panel embed `<iframe>`** ke URL Streamlit Community Cloud (`VITE_STREAMLIT_DASHBOARD_URL`) untuk eksplorasi visual interaktif, filter lanjutan, dan unggah file Excel.
   - Jika `<iframe>` Streamlit sedang *sleeping* / gagal dimuat, tombol *"Buka Dasbor di Tab Baru"* dan KPI Native di Express tetap berfungsi penuh.
2. **Sumber Data Streamlit (Opsi Sinkronisasi untuk Ezra):**
   - **Opsi A (Direkomendasikan — via Read-Only API Express):** Streamlit memanggil endpoint Express dengan header `X-Internal-API-Key` agar tidak perlu memegang kredensial langsung ke DB produksi:
     - `GET /api/v1/analytics/overview`
     - `GET /api/v1/analytics/receivables` (isi `v_customer_receivable_balances`)
     - `GET /api/v1/analytics/sales-stock` (isi `v_product_sales_summary`)
     - `GET /api/v1/analytics/cashflow` (isi `v_monthly_cash_summary`)
   - **Opsi B (Alternatif via Unggahan CSV/Excel atau Koneksi Read-Only Postgres):** Jika Ezra ingin menyambungkan Streamlit langsung ke 3 SQL Views di Neon (`v_customer_receivable_balances`, `v_monthly_cash_summary`, `v_product_sales_summary`) menggunakan user database *read-only*, struktur view pada [schema.sql](../database/schema.sql) sudah siap pakai.

---

## 5. Poin Konfirmasi Singkat untuk Tim (Async Review `T02-D02`)

- **Untuk Naufal & Robbi (`T12`, `T13`):** Apakah 8 fitur pada `POST /ai/v1/risk-predict` sudah cocok sebagai kontrak awal, atau ada nama fitur yang ingin disesuaikan setelah *wrangling*?
- **Untuk Ezra (`T11`):** Lebih nyaman mengambil data dasbor Streamlit dari 4 endpoint `/api/v1/analytics/*` (Opsi A) atau koneksi langsung ke 3 SQL Views di PostgreSQL (Opsi B)?
- **Untuk Arif (`T07`, `T09`, `T10`):** Apakah daftar endpoint `/production-qc`, `/employees`, `/attendances`, `/payrolls`, dan `/cash-transactions` sudah mencukupi seluruh aksi UI yang direncanakan?
