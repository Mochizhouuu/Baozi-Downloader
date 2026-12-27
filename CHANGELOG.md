# CHANGELOG

Format: daftar perubahan dari atas (terbaru) ke bawah. Nomor versi mengikuti
`package.json`.

## [5.0.0]

### Diberhapus
- Opsi Proxy 2 di UI (dulu `corsproxy.saputroagusdwi0.workers.dev`).
  Proxy 1 (`corsproxy.apptamvan12.workers.dev`) kini satu-satunya proxy.

### Tambah
- `public/assets/core.js` — helper murni (parser chapter, daftar host,
  pesan error, ambang deteksi, rencana crop, sniff format gambar,
  konkurensi) yang dipakai bersama oleh aplikasi browser dan tes Node.
- `worker/index.js` — worker proxy + report dengan penguatan: allowlist
  host target, validasi ulang tiap redirect, hanya HTTPS port 443 tanpa
  kredensial di URL, CORS terbatas origin resmi, metode per jalur,
  cookie/Authorization klien tidak diteruskan, header upstream yang
  berisiko dihapus, timeout mencakup streaming body, batas ukuran body,
  `/report` dengan sanitasi payload, rate-limit opsional (binding
  `PROXY_RATE_LIMITER` / `REPORT_RATE_LIMITER`, fail-open).
- `public/assets/theme-init.js` & `public/assets/analytics.js` — inline
  script di `index.html` dipindah ke file lokal agar CSP bisa ditingkatkan.
- CSP di-enforce (`Content-Security-Policy`, bukan lagi Report-Only) via
  `public/_headers` pada dokumen HTML saja; `nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy`, `Permissions-Policy`.
- OpenCV.js naik ke **4.14.0** (bundel lokal `public/opencv/opencv.js`)
  dengan urutan sumber: lokal → docs.opencv.org 4.14.0 → 4.8.0 (darurat),
  timeout per percobaan + proteksi double-settle + tombol muat ulang.
- `public/assets/...` struktur baru: situs dipindah ke `public/`,
  `netlify.toml` (`publish = "public"`), duplikat aset dihapus
  (`opencv.js` root, `assets/banners/*.png`, `assets/favicon/*`).
- UI: pesan error dalam Bahasa Indonesia + tombol "Coba lagi" inline
  di bawah form URL, umpan balik laporan yang dapat diakses, tidak ada
  `alert()` lagi.
- Robustness: ambang banner ketat, rencana crop aman (konten minimal,
  hanya sisi yang lebih kuat bila keduanya terdeteksi), sniff format
  gambar dari byte (JPEG/PNG/GIF/WebP/AVIF), konversi AVIF, konversi
  URL gambar ke host statis, konkurensi unduh 3 dengan abort.
- Tes: `tests/worker.test.mjs`, `tests/core.test.mjs`
  (kontrak DOM + precache service worker), `tests/csp.test.mjs`,
  `tests/opencv.test.mjs` (runtime OpenCV ter-verify),
  `tests/restructure.test.mjs`, `tests/serve.test.mjs`,
  dan tes browser `tests/e2e/*` (Playwright): smoke, URL tidak didukung,
  tema/pengaturan, form laporan (sukses + gagal 429), unduhan lengkap
  dengan proxy tiruan (ZIP diverifikasi), pemulihan lewat tombol coba
  lagi, dan screenshot desktop/mobile + kandidat OG.
- CI: `.github/workflows/ci.yml` menjalankan tes Node + Playwright
  (Chromium) dengan artefak screenshot/OG. CI tidak men-deploy apa pun.

- **Redesain Tahap 3 — visual refresh "ink & jade"**: palet mengikuti
  warna logo (latar hampir-hitam / kertas sejuk, aksen cyan→emerald).
  CTA & progres memakai gradasi persis logo (`#49b9d1 → #50d5a1`).
  Tipografi Space Grotesk + Inter (mono sistem), radius lebih kaku,
  spacing compact, CTA full-width di ponsel, konfirmasi sukses unduhan,
  catatan `noscript`.
- **Aset OG resmi** `public/og.png` (1200×630, generator
  `scripts/make-og.py`); `og:image`/`twitter:image` kini menunjuk
  `https://baozidownloader.my.id/og.png` (bukan lagi ibb.co).

### Ubah
- `public/sw.js` — `CACHE_NAME` dinaikkan menjadi `baozi-v11`, precache
  aset baru (`theme-init.js`, `analytics.js`, `core.js`).
- `public/_headers` — CSP diperketat (tanpa `unsafe-inline`),
  `upgrade-insecure-requests`; `script-src` tetap mengizinkan `unsafe-eval`
  karena bundel resmi OpenCV.js membangun wrapper dengan `Function`
  constructor (Embind), plus `wasm-unsafe-eval` untuk WASM-nya.
- Pengaturan sensitivitas disimpan sebagai nilai terformat `0.50`/`0.58`/`0.70`.
- `fetchRawImage` mempercayakan extension pada hasil sniff, bukan URL.
- Dependency dev: `jsdom` 31 (audit bersih), `jszip` dipin 3.10.1
  (sama dengan SRI di HTML), `@playwright/test`.

## [4.0.0] — rilis sebelumnya
Versi V4 (struktur lama, OpenCV 4.8.0, dua opsi proxy, tanpa tes/CI).
