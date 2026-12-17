// Server mode pengembangan. `.env` dimuat di sini (bukan lewat flag --env-file) karena di Windows
// kombinasi --watch-path dengan --env-file membuat Node memantau SELURUH folder proyek (.git, node_modules, dll.),
// sehingga server restart terus dan FE sesekali menampilkan "Tidak dapat terhubung ke server".
// Perubahan .env tidak memicu restart; jalankan ulang `npm run dev` setelah mengubahnya.
process.loadEnvFile('.env');
await import('../src/server.js');
