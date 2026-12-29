# Keyfront Lite — Baozi Downloader V5

Mode: **redesign** (seluruh UI) + fitur baru **Search** (cari judul → karya → chapter → URL terisi).

## Brief
- Bahasa visual: "ink & jade" — nyaris-hitam sejuk (gelap) / putih sejuk (terang), aksen jade,
  gradasi brand logo `#49b9d1 → #50d5a1` (--grad) untuk CTA, stepper, fill progres.
- Kompak, mobile-first (360–400px), tanpa onboarding/tutorial, copy minimal.
- Semua warna/ukuran dari `public/assets/tokens.css`.
- Perilaku & data flow lama dijamin: semua DOM id di `app.js`, CSP `public/_headers`,
  55 test Node + 7 Playwright, pipeline OpenCV, proxy corsproxy.

## Keputusan
| Keputusan | Alasan | Alternatif yang ditolak |
|---|---|---|
| Layout overflow-safe: track grid `minmax(0, 1fr)`, `min-width: 0` di seluruh rantai flex, `overflow-x: clip` di html/body | CTA "Unduh" terpotong + panel keluar viewport di webview (bukti: screenshot 720×1600); `1fr` = `minmax(auto,1fr)` membolehkan track melebar lewat min-content | magic padding / `!important` |
| Header app bar 2 baris: tile logo 40px + 3 tombol ikon / judul 17px di bawah | Kompak & proporsi baru; item fixed-size tidak mungkin overflow | logo 56px + judul besar inline (versi lama) |
| Container `--container: 36rem` (576px) | Lebih ramping dari 40rem; dua pane tetap di ≥64em | 40rem lama |
| Chip status OpenCV pindah ke baris label form (`field-row`) | Hemat satu baris; status tetap dekat tombol CTA | baris `status-row` terpisah |
| Menu URL & Cari dipisah jadi **tab dalam satu panel** (bukan dua panel bertumpuk) | Permintaan user: "menu masukkan url sama Cari dipisah, jangan jadi satu panjang"; halaman lebih pendek satu panel, dua mode jelas | dua panel bertumpuk (versi sebelumnya) |
| Font: Bricolage Grotesque (display) + stack sistem (body) | Space Grotesk & Inter font reflex (dilarang slop-lint); hanya 1 keluarga diunduh; sistem = cepat di HP | `keyfront-lite-allow` membebaskan font lama (ditolak: melanggar semangat skill) |
| `::selection` warna teks `--cta-contrast` (#081414) | Putih di atas aksen 2.84:1 < 4.5:1 (slop-lint) | putih lama |
| Log awal "Siap." + event online di-drop; hanya offline yang tercatat | Log lama seret: "Memuat…› Koneksi internet kembali." saat load biasa | log semua event jaringan |
| Font kecil dinaikkan ke 12px (`.step`, `.report-tag`); target sentuh 44px (chip, log-toggle, alert-close, search) | Aturan mobile skill; 0.7rem/0.625rem di bawah ambang | ukuran lama |
| Search: halaman search & series twmanga via proxy generik, parse regex client-side (diadaptasi dari Trial-Fetch) | Worker corsproxy sudah generik + allowlist twmanga; tanpa deploy worker baru | port `?action=search` ke worker (butuh deploy CF) |
| **REVISI:** Search lewat endpoint baru worker `GET /search` & `GET /series` (parse server-side, JSON) | Bukti live: halaman /search twmanga yang diambil via proxy generik TIDAK memuat markup hasil (halaman shell; query "leveling" = 0 hasil; regex lama salah kelas: judul di dalam teks `<a>` bukan `<span>`); parsing di browser rapuh | parse client-side |
| Whitelist path `/cover/` hanya di `static-tw.baozimh.com` (mirror resmi Baozi) di branch gambar proxy; CDN lain tetap ditolak | Cover hasil search hidup di `static-tw.baozimh.com/cover/…` yang tadinya diblok filter junk-path | longgarkan untuk semua CDN |
| Cover tetap di-fetch client-side via proxy generik → blob: (CSP img-src hanya 'self' data: blob:), fallback placeholder monogram | CSP tidak boleh dilebarkan | menambah host ke img-src |
| sw.js `CACHE_NAME` → `baozi-v17` (lalu `baozi-v18` setelah worker search) | Setiap perubahan asset wajib bump | v16 |

## Pengecualian (keyfront-lite-allow)
- `sri-missing` — gtag.js (index.html): Google tidak menyediakan hash SRI stabil untuk gtag.js;
  script dibatasi allowlist CSP `script-src` dan bukan esensial. Diungkapkan ke user.
- Temuan di `tests/core.test.mjs` (mixed-content `http://`, `javascript:` URL, nilai sensitif di
  query) & `tests/opencv.test.mjs` (`new Function`): fixture test sengaja (menguji penanganan URL
  berbahaya), bukan kode produksi — di luar scope perubahan.
- Temuan di `tests/artifacts/playwright-report/` (innerHTML, dense-padding, kontras): artefak
  hasil generate test, sudah gitignored — di luar scope.

## Verifikasi (zero-Chromium)
- `verify.mjs` + `layout_check` + `slop_lint` + `gradient.mjs --match public/assets/tokens.css`
  + `security_scan` + `icons`: hasil tercatat di laporan akhir.
- `npm test` (55 Node) + Playwright `--list` (7) lokal; CI GitHub Actions menjalankan keduanya.
