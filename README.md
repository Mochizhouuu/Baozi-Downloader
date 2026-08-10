# Baozi Downloader

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![PWA](https://img.shields.io/badge/PWA-ready-5A0FC8.svg)](#)
[![Made with](https://img.shields.io/badge/made%20with-JavaScript-F7DF1E.svg)](#)

Downloader untuk komik/manga dari Baozimh, berjalan langsung di browser tanpa perlu instalasi.

## Daftar Isi

- [Fitur](#fitur)
- [Cara Pakai](#cara-pakai)
- [Proxy](#proxy)
- [Struktur Proyek](#struktur-proyek)
- [Lisensi](#lisensi)

## Fitur

- Unduh chapter komik dari Baozimh sebagai kumpulan gambar
- Dukungan PWA — bisa di-install dan dipakai offline (`manifest.json`, `sw.js`)
- Pemrosesan gambar di sisi klien menggunakan OpenCV.js
- Berjalan sepenuhnya di browser, tanpa backend tambahan di sisi pengguna

## Cara Pakai

1. Buka `index.html`, baik langsung dari browser maupun via hosting statis (misalnya GitHub Pages).
2. Masukkan URL chapter/komik Baozimh yang ingin diunduh.
3. Tunggu proses selesai, lalu unduh hasilnya.

## Proxy

Karena keterbatasan CORS pada API Baozimh, aplikasi ini bergantung pada proxy untuk meneruskan request. Proxy resmi yang digunakan adalah [**Baozi-Proxy**](https://github.com/Mochizhouuu/Baozi-Proxy) — Cloudflare Worker yang meneruskan request ke domain Baozimh dengan header yang sesuai.

Ingin menjalankan proxy sendiri? Ikuti panduan setup di repo [Baozi-Proxy](https://github.com/Mochizhouuu/Baozi-Proxy), lalu arahkan konfigurasi proxy di aplikasi ini ke URL worker milikmu.

## Struktur Proyek

```
.
├── index.html      # Halaman utama aplikasi
├── manifest.json   # Konfigurasi PWA
├── sw.js           # Service worker
├── opencv.js       # Library pemrosesan gambar
└── assets/         # Aset pendukung
```

## Lisensi

Didistribusikan di bawah [MIT License](./LICENSE).
