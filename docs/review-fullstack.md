# Panduan Review Fullstack Maltajaya

Gunakan Frontend dan Backend dari pasangan PR review yang saling tertaut. Baseline perapian adalah Frontend `eaebb18` dan Backend `15fdbf8`. Bukti uji dengan SHA persis tercantum di kedua PR.

## Setup dari clone bersih

1. Siapkan Node.js 22.12 atau lebih baru, npm, serta Docker dengan PostgreSQL 16. Salin `.env.example` Backend ke `.env`.
2. Isi `POSTGRES_DB=maltajaya_review_qa`, buat `POSTGRES_PASSWORD` dan `JWT_SECRET`, lalu samakan nama, user, password, dan port di `DATABASE_URL`. Jalankan `npm ci`, `npm run db:up`, dan `npm run db:migrate`. Verifikasi migrasi `008` muncul di keluaran.
3. Jalankan `npm run seed:users` dan `npm run seed:review`. Lihat akun yang dihasilkan di `seed-credentials.local.txt`. Jalankan `npm run dev` dan cek [kesehatan API](http://localhost:5000/api/v1/health).
4. Di [repo Frontend](https://github.com/maltajaya3-yog/MaltaJaya-Frontend), salin `.env.example` ke `.env.local`, lalu jalankan `npm ci` dan `npm run dev`. Buka [halaman login](http://localhost:5173/login).

Jalankan `npm run build` dan `npx eslint src` di Frontend. Untuk mengulang data awal secara penuh, gunakan database uji baru. Seed review dapat diulang pada database yang sama dan menjaga perubahan demo yang sudah dibuat.

## Alur dan hasil yang diharapkan

| Peran dan menu | Langkah uji | Hasil yang diharapkan |
|---|---|---|
| Inventory · Nota dan Stok | Simpan nota tempo 3 unit `DEMO PT-120` untuk `DEMO-REV-TOKO`, lalu cetak ulang. | Saldo 10 menjadi 7 tepat sekali. Nota A4 menampilkan kode, detail sintetis, dan total. Cetak ulang menjaga saldo 7. |
| Inventory → Produksi → QC | Di Nota Baru masukkan `DEMO REV QC` sebanyak 4 unit dari stok awal 1, lalu ajukan kekurangan. Dari akun Produksi tekan **Kerjakan**, isi perajin `DEMO-REV-B01`, lalu periksa batch dari akun QC. | Kebutuhan tercatat untuk 3 unit. Batch tertaut. Setelah 3 unit lolos, status menjadi **Selesai** dan stok bertambah 3. |
| Manager · Piutang → Kas | Bayar cicilan dan lunasi nota tempo. Ulangi permintaan API dengan ID permintaan yang sama dalam pengujian regresi. | Buku piutang turun sampai nol dan Kas memiliki satu baris per pembayaran. |
| Manager · Payroll → Absensi → Kas | Catat 1,5 hari untuk `DEMO-REV-H01` pada periode 14 hari yang sudah berakhir. Buat draf, koreksi menjadi 2 hari, hitung ulang, lalu catat pembayaran. | Saat periode hanya memuat catatan itu, draf Rp180.000 menjadi Rp240.000. Kas mencatat satu pengeluaran dan absensi terkunci. |
| Semua role · Desktop dan ponsel | Masuk dengan akun yang berbeda. Lihat menu role dan coba buka halaman keuangan dengan akun non-Manager. | Menu yang sah tersedia di desktop dan ponsel. Keuangan hanya tersedia untuk Manager. Harga tidak diterima role Produksi dan QC. |

Cetak juga satu nota dengan lebih dari 25 baris. Periksa ukuran A4, baris awal sampai akhir, dan total. Setelah QC menyimpan hasil di sesi terpisah, muat ulang halaman Produksi untuk memperbarui tampilannya.

## Menafsirkan hasil

Data demo, kontak, dan rekening bawaan bersifat sintetis. Dasbor Analisis, Risiko AI, dan tab Simulasi Payroll menampilkan simulasi. Pencatatan absensi dan payroll operasional memakai API.

Gunakan database uji dan akun yang berbeda dari lingkungan operasional. Kredensial seed disimpan lokal dan tidak dimasukkan ke PR atau berkas review.
