# Panduan deployment Maltajaya Capstone — A26-CS197

**Tanggal pembaruan:** 19 Desember 2026
**Status:** kandidat rilis Capstone telah online dan lulus pengujian integrasi teknis. UAT fungsional akhir dan review privasi artefak model menjadi pekerjaan tim sebelum pengumpulan.

## 1. Akses dan pemisahan lingkungan

| Layanan | Capstone (data demonstrasi) | Operasional mitra (rilis terpisah) |
| --- | --- | --- |
| Frontend | [maltajaya-capstone.vercel.app](https://maltajaya-capstone.vercel.app/login) | [maltajaya-neon-preview.vercel.app/login](https://maltajaya-neon-preview.vercel.app/login) |
| Backend Express | [API Capstone](https://maltajaya-capstone-api.vercel.app/api/v1/health) | Project `maltajaya-neon-preview-api` |
| Database | Neon project `maltajaya-capstone`, database `maltajaya_capstone` | Neon project operasional yang telah tersedia |
| Foto produk | Private Blob `maltajaya-capstone-images` | Private Blob tersendiri perlu disiapkan ketika rilis operasional disetujui |
| FastAPI | [maltajaya-capstone-ai.vercel.app](https://maltajaya-capstone-ai.vercel.app/health) | [maltajaya-ai.onrender.com](https://maltajaya-ai.onrender.com/health) |
| Streamlit | [maltajaya-capstone-ds.streamlit.app](https://maltajaya-capstone-ds.streamlit.app) | [maltajaya-dashboard.streamlit.app](https://maltajaya-dashboard.streamlit.app/) |

Capstone menggunakan database yang dibuat kosong, empat akun demo, katalog dan transaksi sintetis, serta dashboard yang membaca API Capstone. Akun reviewer dibagikan melalui jalur internal. Production Vercel pada project yang bernama **Capstone** memberi URL stabil publik untuk penilaian. Deployment operasional mempunyai project dan resource tersendiri.

Domain resmi operasional telah disepakati tim sesuai tautan yang sudah dibagikan Robbi kepada pihak Malta Jaya. Pertahankan `https://maltajaya-neon-preview.vercel.app/login` sebagai alamat yang diberikan kepada karyawan untuk rilis operasional berikutnya. Alias `maltajaya-ops.vercel.app` tetap tercatat sebagai alias yang sudah ada. Pengumpulan Capstone menggunakan `https://maltajaya-capstone.vercel.app/login` dan data demonstrasi terisolasi.

## 2. Referensi source dan deployment

| Repo | SHA source deployment | SHA main setelah merge Blob |
| --- | --- | --- |
| [MaltaJaya-Frontend](https://github.com/maltajaya3-yog/MaltaJaya-Frontend) | [`fe8490410d5bfdda11415d1a4f0bb4743805bab6`](https://github.com/maltajaya3-yog/MaltaJaya-Frontend/commit/fe8490410d5bfdda11415d1a4f0bb4743805bab6) | [`5775dc2694c2d99959fc5633eb1115d7fafdd20e`](https://github.com/maltajaya3-yog/MaltaJaya-Frontend/commit/5775dc2694c2d99959fc5633eb1115d7fafdd20e) |
| [MaltaJaya-Backend](https://github.com/maltajaya3-yog/MaltaJaya-Backend) | [`f94c38e7df63842f4c8ac999761ea24fc4213ca5`](https://github.com/maltajaya3-yog/MaltaJaya-Backend/commit/f94c38e7df63842f4c8ac999761ea24fc4213ca5) | [`7af830f6af87a6366d99c494522b91b945771933`](https://github.com/maltajaya3-yog/MaltaJaya-Backend/commit/7af830f6af87a6366d99c494522b91b945771933) |
| [MaltaJaya-AI](https://github.com/maltajaya3-yog/MaltaJaya-AI) | [`f1b1f27bb81b37090730032f2267c3eaf7827d6e`](https://github.com/maltajaya3-yog/MaltaJaya-AI/commit/f1b1f27bb81b37090730032f2267c3eaf7827d6e) | Source `main` pada saat deploy |
| [MaltaJaya-DS](https://github.com/maltajaya3-yog/MaltaJaya-DS) | [`6520044de6b5a5be272e3bf01d6f366c2dd00e64`](https://github.com/maltajaya3-yog/MaltaJaya-DS/commit/6520044de6b5a5be272e3bf01d6f366c2dd00e64) | Branch `deploy/capstone-synthetic` |

Merge [PR Backend #19](https://github.com/maltajaya3-yog/MaltaJaya-Backend/pull/19) dan [PR Frontend #26](https://github.com/maltajaya3-yog/MaltaJaya-Frontend/pull/26) telah selesai. Kedua tree `main` pada SHA merge di atas identik dengan tree source Blob yang telah dipakai untuk deployment Capstone.

| Deployment aktif Capstone | ID Vercel |
| --- | --- |
| FE | `dpl_2fyWEAAkoLosD944JpWYSvpFhgCC` |
| BE | `dpl_DKz2erdPpKS6nCxgUnt4QNNKkHgZ` |
| AI | `dpl_GZPqMwnvC5W64AHBGzVuNs7Xwjya` |

Artefak FE, BE, dan AI dibuat dari Git archive dengan metadata `sourceCommit`. Adapter hosting di bagian 4 dan 5 diterapkan pada salinan deploy. Verifikasi `git rev-parse '<SHA>^{tree}'` menghasilkan tree FE `335b6cb0a7c04da8d4dc9d9cff0fafa442ea88c5` dan BE `e575d9f0a7b2f23b56079a884aee9a7fe2b6a3de` untuk source serta SHA merge di atas.

## 3. Database dan data demo

Siapkan project Neon baru dengan PostgreSQL 16 di region Singapura, database bernama `maltajaya_capstone`. Gunakan connection string **direct** saat provisioning. Backend online menggunakan connection string pooled. Pastikan seluruh koneksi menunjuk database Capstone yang terpisah.

Di checkout Backend pada versi di bagian 2, jalankan `npm ci`. Siapkan `.env` lokal berisi `DATABASE_URL` direct, `CAPSTONE_DATABASE_HOST` (hostname endpoint direct tanpa skema/kredensial), `JWT_SECRET` acak minimal 32 karakter, dan `BOT_PASSWORD` acak minimal 16 karakter. Jalankan:

```sh
node --env-file=.env scripts/bootstrap-capstone.mjs
```

Skrip provisioning memeriksa nama dan hostname database, menerapkan `database/schema.sql` pada database kosong, menjalankan migrasi `000`–`016`, membuat akun demo, lalu mengisi contoh katalog, stok, pelanggan, karyawan, nota, dan kas. Nama file kredensial akun yang dihasilkan adalah `seed-credentials.local.txt`. Simpan secara privat dan gunakan `BOT_PASSWORD` yang sama untuk akun layanan AI. Pertahankan secret yang sama jika provisioning perlu diulang pada database demo yang sama.

Data awal saat deployment meliputi 13 produk, 3 toko contoh, 5 karyawan, 3 nota, 3 transaksi kas, 4 akun demo dan 1 akun baca katalog AI. SKU `P-010` berharga Rp120.000 dengan stok awal 10. Data dapat berubah karena pengujian reviewer. Artefak gambar demo diunggah melalui UI dengan foto yang memang dibuat untuk demonstrasi.

## 4. Deployment frontend dan backend

Gunakan Node.js 22 untuk Backend dan versi Node yang mendukung Vite pada Frontend. Buat dua project Vercel terpisah, `maltajaya-capstone-api` dan `maltajaya-capstone`. Pada project API, buat private Blob Store khusus Capstone dan hubungkan ke environment Production proyek tersebut sehingga `BLOB_READ_WRITE_TOKEN` tersedia hanya di backend.

**Backend runtime environment**

| Nama | Nilai atau sumber |
| --- | --- |
| `DATABASE_URL` | Secret pooled connection Neon Capstone |
| `DATABASE_URL_UNPOOLED` | Secret direct connection Neon Capstone untuk migrasi |
| `JWT_SECRET` | Secret acak khusus Capstone |
| `CORS_ORIGIN` | `https://maltajaya-capstone.vercel.app` |
| `PUBLIC_URL` | `https://maltajaya-capstone-api.vercel.app` |
| `PRODUCT_IMAGE_STORAGE` | `blob` |
| `BLOB_READ_WRITE_TOKEN` | Secret dari private Blob Store Capstone |
| `AI_SERVICE_URL` | `https://maltajaya-capstone-ai.vercel.app` |
| `AI_API_KEY` | Secret yang sama dengan `INTERNAL_API_KEY` pada AI Capstone |
| `AI_TIMEOUT_MS` | `45000` |

Pada salinan artefak Backend, sertakan `src`, `package.json`, dan `package-lock.json`. Tambahkan `export default app;` di akhir `src/app.js` (app sudah diekspor sebagai named export), set `engines.node` menjadi `22.x` pada package untuk hosting, dan tambahkan `vercel.json` berikut:

```json
{"framework":"express","regions":["sin1"]}
```

**Frontend build environment**

```dotenv
VITE_API_BASE_URL=https://maltajaya-capstone-api.vercel.app/api/v1
VITE_DS_DASHBOARD_URL=https://maltajaya-capstone-ds.streamlit.app
VITE_INVOICE_CONTACT=Kontak contoh 0000 0000 0000
VITE_INVOICE_BANK=Rekening demo 0000000000
VITE_INVOICE_ADDRESS=Alamat sintetis Capstone
VITE_COMPANY_WHATSAPP_NUMBER=6281200000000
```

Widget chat katalog memanggil `POST ${VITE_API_BASE_URL}/public/chat` di backend, lalu backend meneruskannya ke FastAPI dengan `AI_SERVICE_URL` dan `AI_API_KEY`. Frontend tidak lagi memerlukan `VITE_AI_CHAT_URL`.

Variabel `VITE_*` dapat terlihat pada browser dan harus bernilai publik yang aman. Gunakan source FE, `vercel.json` repo, `npm ci`, dan `npm run build` (output `dist`). Untuk setiap artefak, lakukan `vercel link --project <nama-project-capstone>` lalu cek `.vercel/project.json` sebelum menjalankan `vercel deploy --prod`. Deploy target Capstone saja. Sertakan `--meta sourceCommit=<SHA-yang-dibuild>` agar provenance mudah diperiksa. Jangan mengunggah `.env`, `.env.local`, file kredensial, `node_modules`, atau data mentah.

Foto produk memakai endpoint `PUT /api/v1/products/:id/image` dengan multipart field `image`, JPG/PNG/WebP maksimal 3 MB. Backend mengonversi ke WebP maksimal 800 × 800 dan menyimpan referensi dalam kolom `image_path`. Endpoint `GET` memerlukan token aplikasi dan role yang boleh melihat stok. Penggantian serta penghapusan foto memakai role Owner/Manajer atau Inventory. Migrasi tambahan untuk Blob tidak diperlukan.

## 5. Deployment AI dan Streamlit

**AI Capstone (FastAPI)**

Gunakan artefak AI dengan Python 3.13. Arsipkan `app`, `artifacts`, `data/synthetic`, `knowledge_base`, `requirements.txt`, dan `.python-version` dari SHA AI yang terdokumentasi. Pada salinan deploy, set `.python-version` ke `3.13` dan tambahkan `server.py` dengan isi `from app.main import app`. Pakai `vercel.json` berikut:

```json
{"framework":"fastapi","regions":["sin1"]}
```

| Nama env | Nilai atau sumber |
| --- | --- |
| `INTERNAL_API_KEY` | Secret yang sama dengan `AI_API_KEY` BE Capstone |
| `GEMINI_API_KEY` | Secret dari Google AI Studio |
| `GEMINI_MODEL` | Default kode `gemini-3.5-flash-lite` |
| `BACKEND_API_BASE_URL` | `https://maltajaya-capstone-api.vercel.app/api/v1` |
| `BACKEND_SERVICE_EMAIL` | `bot@capstone.example.test` |
| `BACKEND_SERVICE_PASSWORD` | Secret `BOT_PASSWORD` dari provisioning database Capstone |
| `PUBLIC_CHAT_ALLOWED_ORIGINS` | `https://maltajaya-capstone.vercel.app` (opsional; sejak chat diteruskan lewat backend, browser tidak memanggil FastAPI langsung) |
| `COMPANY_WHATSAPP_NUMBER` | Nomor placeholder demo |
| `COMPANY_WHATSAPP_LABEL` | `Admin Demo Capstone` |

Link salinan ke project `maltajaya-capstone-ai`, lalu deploy secara manual ke environment Capstone. Health check harus menyatakan model risiko dan katalog loaded. Endpoint ringkasan Gemini harus menghasilkan teks generatif. Jika model Google mengalami 503 sementara, ulangi setelah jeda dan catat hasil aktual.

**Catatan audit privasi AI:** kode inference memakai API dan snapshot Capstone. Hash file model harga dan klasifikasi katalog dalam artefak deploy identik dengan repo AI SHA `f1b1f27`. Laporan evaluasi katalog menyatakan `dataset_summary.is_synthetic_data: false`, sedangkan laporan risiko menyatakan `is_synthetic_data: true`. PIC AI perlu menetapkan provenance dan izin penggunaan artefak untuk submission, atau menerbitkan model katalog dari dataset sintetis. Klaim bahwa seluruh proses pelatihan AI menggunakan data sintetis belum dapat dibuat.

**Streamlit Capstone**

Deploy repo DS branch `deploy/capstone-synthetic`, entrypoint `capstone_streamlit_app.py`, menggunakan subdomain `maltajaya-capstone-ds.streamlit.app`. Entrypoint menggunakan API Capstone, memerlukan token khusus Owner, memakai fixture sintetis untuk katalog/payroll/absensi dan menolak koneksi Google Sheets operasional serta konfigurasi anonim. Tidak perlu memasang kredensial Google Sheets atau database pada app Capstone. Apabila membuat deployment dengan domain API berbeda, sesuaikan konstanta `CAPSTONE_API` dan konfigurasi FE secara seragam, kemudian verifikasi empat tab.

## 6. Bukti pengujian integrasi

| Pemeriksaan teknis | Hasil yang sudah diperoleh |
| --- | --- |
| Akses login FE tanpa autentikasi Vercel | HTTP 200 |
| Login empat role | 4/4 HTTP 200 |
| Backend health | HTTP 200, database ok |
| Token DS dan tiga dataset dari API | HTTP 200; akses tanpa token HTTP 401 |
| Streamlit piutang, penjualan & stok, kas, ringkasan | 4/4 tampil lewat iframe Owner |
| Upload, baca private, hapus foto sintetis | HTTP 200, 200, 200; akses anonim 401 |
| Chatbot katalog dan CORS | HTTP 200; data katalog sintetis Capstone |
| Model skor risiko dan audit harga | HTTP 200; backend risk run HTTP 201, 2 toko contoh |
| Ringkasan Gemini | FastAPI HTTP 200; BE HTTP 201, provider `gemini:gemini-3.5-flash-lite`, `is_fallback: false`; tampil menurut verifikasi Dwi |

Pengujian fungsional menyeluruh, termasuk urutan QC dan pembatasan nota tempo non-toko, tetap menjadi UAT Anisa. Hasil smoke test di atas menggunakan lingkungan demonstrasi dan tidak menggantikan sign-off UAT. Periksa juga notebook AI/DS dan data yang akan dimasukkan ke ZIP sebelum submission.

## 7. Kendali rilis dan rollback

Pada 19 Desember 2026, project Vercel FE/BE Capstone, QA/operasional, serta cadangan tidak terhubung secara otomatis ke GitHub. Merge dua PR Blob tidak mengubah URL deployment aktif. Sebelum rilis baru, cocokkan kembali source SHA, metadata, nama project, environment, dan data target.

Untuk rollback Capstone, gunakan deployment ID yang tercatat pada bagian 2 sebagai referensi kandidat yang telah diuji. Prior deployment AI sebelum pemasangan Gemini adalah `dpl_2PZY3s9Bexya3SuC6JrBzvk14ijs`. Pemulihan database dan Blob memerlukan pertimbangan terpisah, karena kode lama sebelum Blob tidak memahami referensi foto baru. Buat backup sebelum migrasi schema atau perubahan data substantif.

Rilis operasional membutuhkan backup Neon, verifikasi dan penerapan migrasi yang masih belum tersedia (`011`–`016` berdasarkan audit sebelumnya), private Blob Store tersendiri, URL/secret khusus operasional, persetujuan penggunaan data dan UAT mitra. Deployment operasional tetap pada FE `dpl_B1NtYcxGyh1kk73Lst3aj3j75yge` dan BE `dpl_8WX8LGhzgiZDdxq9jDbUff8mE5pN` setelah merge Blob. Konfigurasi Production operasional belum diubah.
