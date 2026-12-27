# Baozi Downloader

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

Downloader chapter komik/manga untuk Baozi/TWManga yang berjalan **langsung di browser**:
gambar diunduh, banner iklan dipotong otomatis dengan OpenCV.js, lalu dikemas
menjadi ZIP — tanpa instalasi, tanpa upload file ke server apa pun.
Versi saat ini: **V5** (cabang `v5`, dalam pengembangan; produksi masih V4).

## Fitur

- Unduh chapter dari Baozi / TWManga (`twmanga.com`, `twbzmg.com`, `baozimh.com`,
  termasuk host aplikasi `appgb1–3.*`) sebagai kumpulan gambar.
- Banner iklan terpotong otomatis oleh **OpenCV.js 4.14.0** (deteksi templat
  `public/banners/*.jpg` + analisis tepi/gelap/warna), sepenuhnya di sisi klien.
- Pengaturan sensitivitas deteksi (0,50 / 0,58 / 0,70), tema terang/gelap,
  riwayat proses, dan panel hasil per halaman (potong/utuh/gagal) dengan
  filter dan pencarian.
- Pesan error dalam Bahasa Indonesia + tombol **Coba lagi** inline
  (URL salah, proxy gagal, OpenCV gagal, gambar gagal) — tanpa `alert()`.
- Laporan masalah dikirim ke Discord lewat endpoint `/report` proxy.
- PWA: bisa di-install, service worker cache, manifest, ikon lengkap.
- Keamanan: CSP yang di-enforce, header keamanan, proxy dengan allowlist
  ketat (lihat di bawah).

## Cara Pakai

1. Buka situs, tempel **URL chapter** (contoh:
   `https://www.twmanga.com/comic/chapter/judul/id.html`).
2. Tunggu status **OpenCV: ready**, lalu klik **Unduh Chapter**.
3. Progres dan hasil per halaman muncul di panel *Hasil*; ZIP
   `Judul-Chapter.zip` diunduh otomatis. Halaman yang gagal bisa dicoba
   lagi lewat tombol *Coba halaman gagal* tanpa mengulang semuanya.
4. **Pengaturan** (ikon gerigi): pilih sensitivitas deteksi.
   **Lapor masalah** (ikon bendera): form dikirim lewat proxy.
   **Tema** (ikon bulan/matahari): ganti terang/gelap.

## Arsitektur & Struktur Proyek

Situs statis disimpan di `public/` (Netlify publish dir):

```
public/
  index.html        shell halaman (tanpa script inline)
  sw.js             service worker (CACHE_NAME: baozi-v14)
  manifest.json     PWA
  _headers          header keamanan + CSP (dibaca Netlify dari publish dir)
  assets/           app.js, core.js, theme-init.js, analytics.js, CSS, ikon
  banners/          templat deteksi banner (JPG, dipakai OpenCV)
  opencv/opencv.js  OpenCV.js 4.14.0 (bundel resmi, ~11 MB)
  og.png            kartu OG 1200x630 (digenerate ulang dengan scripts/make-og.py)
worker/
  index.js          Cloudflare Worker: proxy allowlist + /report
  (wrangler.toml)   konfigurasi referensi — deployment MANUAL
tests/              tes Node + tes browser Playwright
scripts/serve-site.mjs  server statis lokal untuk dev & Playwright
```

- `public/assets/core.js` berisi helper murni (parser URL chapter, daftar
  host, pesan error, ambang/crop, sniff format gambar, konkurensi) dan
  dipakai bersama oleh aplikasi dan tes Node.
- Frontend tidak berbicara langsung dengan situs sumber; semua lalu-lintas
  lewat **proxy** (di bawah). Gambar dikonversi ke host statis
  `static-tw.baozimh.com` agar header browser asli yang dipakai.

## Proxy (Cloudflare Worker)

Proxy saat ini: `https://corsproxy.apptamvan12.workers.dev`
(didefinisikan di `public/assets/core.js`).

Worker versi baru di `worker/index.js` sudah dipertebal: allowlist host
target (termasuk host gambar `*.baozicdn.com` / `*.bzcdn.net`), validasi
ulang **setiap redirect** (HTTPS, port 443, tanpa kredensial di URL), CORS
terbatas origin resmi (`https://baozidownloader.my.id`, lokal hanya saat
`ALLOW_LOCAL_DEV=true`), metode per jalur, **tidak pernah meneruskan
cookie/Authorization klien**, membuang header upstream yang berisiko
(`Set-Cookie` dll.), timeout mencakup streaming body, batas ukuran body
(HTML 25 MB, gambar minimal 1 KB), dan `/report` dengan sanitasi payload
(`nickname` ≤ 80, `issue` ≤ 1000, timestamp, `allowed_mentions`), plus
rate-limit opsional.

**Deployment manual, tidak otomatis dari repo/CI ini.** Langkah:

```bash
npx wrangler login
# sesuaikan name di wrangler.toml (atau pakai --name <nama-worker>)
npx wrangler deploy            # dari repo root; pakai wrangler.toml referensi
npx wrangler secret put DISCORD_WEBHOOK_URL
```

Jika deployment dilakukan dengan menempelkan `worker/index.js` ke dashboard
Cloudflare, tambahkan juga dua binding rate-limit
(`PROXY_RATE_LIMITER`, `REPORT_RATE_LIMITER` —Workers Rate Limiting,
fail-open bila tidak ada) dan secret `DISCORD_WEBHOOK_URL`.
Setelah worker baru aktif, pastikan URL-nya sama dengan `PROXY_URL` di
`public/assets/core.js`.

## Pengembangan

```bash
npm ci
npm test               # tes Node: worker, core, CSP, restructure, opencv, serve
npm run serve          # server statis di http://localhost:4173 (terapkan public/_headers)
npm run test:e2e       # Playwright: smoke, unduhan tiruan, screenshot, OG
```

Tes browser memakai server statis lokal; JSZip diambil dari
`node_modules` (byte identik dengan build CDN 3.10.1 yang di-SRI di HTML),
analitik/font distub, dan proxy dimock — jadi tidak ada jaringan
ketiga-pihak. Artefak (screenshot, kandidat OG, hasil ZIP) masuk
`tests/artifacts/`.

## CI & Rilis

- `.github/workflows/ci.yml` menjalankan tes Node lalu Playwright (Chromium)
  dan mengunggah artefak browser. **CI tidak men-deploy apa pun.**
- Frontend: Netlify (`netlify.toml`, `publish = "public"`; `public/_headers`
  terbaca dari publish dir). Rilis setelah merge branch `v5`.
- Worker: deployment manual ke Cloudflare (lihat di atas).

## Catatan Keamanan

- CSP di-enforce hanya pada dokumen HTML (`public/_headers`), bukan `sw.js`,
  agar fetch service worker tetap bebas. `script-src` memakai
  `'unsafe-eval'` + `'wasm-unsafe-eval'` karena bundel resmi OpenCV.js
  (Embind) membuat wrapper lewat `Function` constructor; tanpa keduanya
  OpenCV gagal memuat. `connect-src` membolehkan `data:` karena bootstrap
  WASM OpenCV mengambil binary yang tertanam (fetch URI `data:`).
  Tidak ada `unsafe-inline`, tidak ada script inline, dan
  `style-src` bebas inline.
### Aset OG
- `public/og.png` adalah kartu 1200×630 (logo BD + tagline, warna persis
  gradasi logo). Digenerate ulang bila perlu: `python3 scripts/make-og.py`
  (Pillow + TTF lokal). `og:image`/`twitter:image` menunjuk
  `https://baozidownloader.my.id/og.png`.

### OpenCV
- `public/opencv/opencv.js` tidak di-precache service worker (terlalu
  besar); ia di-cache on-demand oleh SW (network-first).
- `public/googlef2130b976c45bc1e.html` adalah verifikasi Google Search
  Console — jangan dihapus.

## Lisensi

MIT — lihat [LICENSE](./LICENSE). Riwayat perubahan: [CHANGELOG.md](./CHANGELOG.md).
