# KEYFRONT-LITE — Baozi Downloader V5

## Brief (redesign total, Des 2026)
- **Arah baru: "Studio Paper"** — tema terang kertas sejuk (`#f3f5f5` / surface putih) dan tema gelap tinta dalam (`#0a0c0c`), satu gradasi brand dari logo `#49b9d1 → #50d5a1`.
- **Tidak mengacu desain sebelumnya.** Layout lama (header 2 baris, tile logo, panel sempit) diganti total:
  - Desktop (`>= 60em`): rel brand sticky di kiri (logo BD besar, judul, 3 tombol aksi bertumpuk, catatan privasi) + workspace di kanan.
  - Tablet (`>= 48em`): header horizontal satu kolom, konten maks 46rem.
  - Mobile: header ringkas, kartu full-width, target sentuh >= 44px, dialog jadi bottom sheet.
- **Bahasa utama Inggris** di seluruh UI (`index.html`, `app.js`, `core.js`, `manifest.json`): label, tombol, aria-label, placeholder, log, error, status, modal, lang="en", manifest `lang: "en"`.
- **Logo BD transparan** (`assets/android-chrome-192x192.png`) ditampilkan utuh tanpa tile/border/crop/filter; ukuran 4rem (mobile), 4.25rem (tablet), 7.5rem (desktop), atribut `width/height="192"` sesuai intrinsik.
- **OG image baru** `public/og.png` 1200×630: latar tinta gelap, logo BD utuh, judul "Baozi Downloader" dengan gradasi brand, tagline Inggris, pill URL. `og:image` dan `twitter:image` memakai file yang sama (kartu `summary_large_image`).
- Semua DOM id/kelas yang dipakai `app.js` dipertahankan; CSP `public/_headers` tidak dilonggarkan; JSON-LD sha256 tetap cocok; alur unduh, search tab, report, OpenCV, proxy utuh.

## Keputusan
| Keputusan | Alasan | Alternatif yang ditolak |
|---|---|---|
| Layout dua kolom desktop: rel brand kiri + workspace kanan | Desktop terasa dirancang khusus, bukan aplikasi mobile yang dilebarkan; aksi & identitas jelas | header atas sempit / panel menumpuk |
| Tema terang "cool paper" + gelap "deep ink" dengan token yang sama | Kontras tinggi, gradasi brand tetap konsisten | palet baru yang keluar dari identitas logo |
| Logo langsung di permukaan, ukuran besar di rel | Logo transparan sebelumnya tampak seperti "T"/hilang saat diberi tile & crop | tile/rounded crop, filter, atau ikon SVG buatan ulang |
| Copy Inggris, kalimat pendek, tanpa onboarding | Permintaan user; UI konsisten satu bahasa | bilingual / campur Indonesia |
| Tombol tutup alert pakai inline SVG (bukan `&times;`) | Aturan keyfront-lite: tanpa glyph simbol/emoji | `&times;` |
| Prefix log `>` (ASCII), bukan `›` | Hindari glyph non-ASCII di log | `›` |
| `og.png` dibuat manual via PIL (Plus Jakarta Sans tersedia + logo PNG) | Tidak butuh Chromium; hasil deterministik dan tajam | screenshot browser (dilarang lokal) |
| `sw.js` `CACHE_NAME` → `baozi-v21` | Setiap perubahan HTML/aset wajib bump agar PWA tidak menyajikan UI lama | v19/v20 |
| **Rapikan desktop (revisi):** hapus subtitle, catatan rail, dan footer ganda; V5 inline di judul; logo BD pakai aset transparan ter-trim `assets/logo-bd.png` (bbox alpha + padding 10px, bukan crop artwork); tombol rail jadi nav-list di desktop; `#logBox` kosong di HTML (tanpa `Ready.› Ready.` dobel); footer tinggal `© 2026 Mochizhouuu` | Feedback user: desktop lebih baik tapi tidak rapi, banyak tulisan tak perlu seperti "Automatic banner cleanup for manga chapters." | mempertahankan teks dekoratif / tile logo |
| Chips filter hasil: label disimpan via `dataset.label` saat init | Teks chip diganti jadi `Label (n)` oleh `app.js` | hardcode label di HTML saja |

## Pengecualian (keyfront-lite-allow)
- `sri-missing` — gtag.js (`index.html`): Google tidak menyediakan hash SRI stabil; dibatasi CSP `script-src` dan non-esensial.
- Temuan di `tests/core.test.mjs` (fixture `http://`, `javascript:` URL) dan `tests/opencv.test.mjs` (`new Function`): fixture test sengaja, bukan kode produksi.
- Temuan di `tests/artifacts/playwright-report/`: artefak test, gitignored.

## Verifikasi (zero-Chromium)
- `node --check public/assets/app.js` & `core.js`: lolos.
- `npm test`: **60/60 pass** (assertion pesan error/UI diperbarui ke Inggris).
- keyfront-lite `layout_check --strict`: 0 error, 0 warning.
- keyfront-lite `slop_lint --strict`: 0 error, 0 warning (shadow CTA dibuat netral).
- keyfront-lite `icons --scan`: 0 error (16 inline SVG).
- keyfront-lite `gradient --scan`: 0 error; `--match tokens.css`: 0 error.
- keyfront-lite `security_scan`: 0 error, 0 warning, 1 waiver (gtag SRI).
- Playwright lokal: list-only (tanpa Chromium); CI GitHub Actions menjalankan smoke/screenshots.
- Live check setelah deploy: `baozidownloader.my.id` menyajikan HTML/CSS/JS/OG baru dan `sw.js` `baozi-v20`.
