# Panduan Lengkap Deploy E-Kinerja V3.1: Google Apps Script → GitHub → Vercel → APK Android

Aplikasi **E-Kinerja Direktorat Kesiapsiagaan — Badan Nasional Pencarian dan Pertolongan** sudah disiapkan agar dapat berjalan secara **hybrid** menggunakan **database Google Spreadsheet yang sudah ada (tanpa mengubah struktur sheet lama)**:

```
Android APK / Browser (Vercel)
        │  POST /api/gas (Anti-CORS)
        ▼
Vercel Serverless Proxy (api/gas.js)
        │  GAS_WEBAPP_URL (Environment Variable aman)
        ▼
Google Apps Script (gas/Code.gs)
        │  SpreadsheetApp.getActiveSpreadsheet()
        ▼
Database Google Spreadsheet Anda (Pegawai, RHK, TW I–IV, FINAL, Users)
```

---

## Struktur Folder Siap Upload ke GitHub (`ekinerja-app/`)

| File / Folder | Fungsi |
|---|---|
| `gas/Code.gs` | Backend Google Apps Script (disalin ke editor Apps Script yang terikat ke Spreadsheet Anda) |
| `api/gas.js` | Proxy Serverless Vercel ke Google Apps Script (mengatasi CORS & menyembunyikan URL GAS) |
| `public/index.html` | Aplikasi web E-Kinerja V3.1 (PWA + dual-mode GAS / Vercel / Android APK) |
| `public/config.js` | Pengaturan URL API untuk Android APK (biarkan kosong `""` di Vercel) |
| `public/manifest.json` | Web App Manifest (PWA & PWABuilder Android) |
| `public/sw.js` | Service Worker PWA |
| `public/icons/` | Ikon aplikasi Android & PWA (`icon-192.png`, `icon-512.png`) |
| `vercel.json` | Konfigurasi output `public/`, API `/api/gas`, dan header PWA di Vercel |
| `capacitor.config.json` | Konfigurasi Capacitor untuk build APK Android |
| `package.json` | Dependensi & skrip npm untuk build Capacitor Android |
| `.github/workflows/build-android-apk.yml` | GitHub Actions otomatis build APK Android di cloud (tanpa perlu install Android Studio) |

---

## Tahap 1 — Update & Deploy Backend Google Apps Script (Database Lama Tetap Utuh)

> **Penting:** Database Google Spreadsheet yang sudah ada **tidak diubah strukturnya**. Semua data Pegawai, RHK, TW I–IV, FINAL, dan akun di sheet `Users` langsung tampil dan bisa diedit.

1. Buka Google Spreadsheet database E-Kinerja Anda yang sudah ada.
2. Klik menu **Extensions → Apps Script**.
3. Buka file `Code.gs`, ganti seluruh isinya dengan isi dari `gas/Code.gs` pada project ini, lalu tekan **Ctrl+S** (Simpan).
   - Pastikan baris `var SPREADSHEET_ID = "";` tetap kosong jika Apps Script terikat langsung ke Spreadsheet Anda.
4. Klik **Deploy → Manage deployments** (jika sudah pernah deploy) atau **Deploy → New deployment** (jika belum):
   - **Select type:** `Web app`
   - **Execute as:** `Me` (akun pemilik Spreadsheet)
   - **Who has access:** **`Anyone` (Siapa saja)** ← *wajib agar Vercel Proxy dapat menghubungi API*
   - Jika memakai *Manage deployments*, klik ikon pensil (**Edit**), pilih **Version: New version**, lalu klik **Deploy**.
5. **Salin URL Web App** yang berakhiran `/exec`, contoh:
   ```
   https://script.google.com/macros/s/AKfycbxxxxxxxxxxxxxxxxxxxxx/exec
   ```
   Simpan URL ini untuk dipakai di **Tahap 3 (Vercel)**.

---

## Tahap 2 — Upload Project ke GitHub

### Cara A: Via Terminal / Git CLI (Disarankan)
1. Login ke [github.com](https://github.com) lalu klik tombol **+** → **New repository**.
2. Isi **Repository name**, misalnya: `ekinerja-kesiapsiagaan` (boleh **Private** atau **Public**), lalu klik **Create repository** *(jangan centang README/gitignore karena sudah ada di folder)*.
3. Buka terminal di folder `ekinerja-app/` lalu jalankan:
   ```bash
   git init
   git add .
   git commit -m "Initial commit E-Kinerja V3.1 (Vercel + PWA + Android APK)"
   git branch -M main
   git remote add origin https://github.com/USERNAME_GITHUB_ANDA/ekinerja-kesiapsiagaan.git
   git push -u origin main
   ```

### Cara B: Upload Langsung via Browser GitHub (Tanpa Git CLI)
1. Buat repository baru di GitHub (`ekinerja-kesiapsiagaan`).
2. Klik **uploading an existing file** di halaman repository.
3. Drag & drop seluruh isi folder `ekinerja-app/` (pastikan struktur folder `api/`, `gas/`, `public/`, `.github/workflows/` ikut terunggah utuh).
4. Klik **Commit changes**.

---

## Tahap 3 — Deploy ke Vercel & Hubungkan ke Database Spreadsheet

1. Buka [vercel.com](https://vercel.com) dan login menggunakan akun **GitHub** Anda.
2. Klik **Add New… → Project**.
3. Pilih repository `ekinerja-kesiapsiagaan` lalu klik **Import**.
4. Pada bagian **Configure Project**:
   - **Framework Preset:** `Other`
   - **Root Directory:** `./` (default)
   - **Build Command:** *(kosongkan)*
   - **Output Directory:** `public` *(sudah otomatis terbaca dari `vercel.json`)*
5. **Wajib — Tambahkan Environment Variable:**
   - Buka bagian **Environment Variables**
   - **Key:** `GAS_WEBAPP_URL`
   - **Value:** *(tempel URL `/exec` Google Apps Script dari Tahap 1)*
   - Centang **Production**, **Preview**, dan **Development**, lalu klik **Add**.
6. Klik **Deploy** dan tunggu ±20–40 detik hingga selesai.
7. Anda akan mendapatkan URL live Vercel, misalnya:
   ```
   https://ekinerja-kesiapsiagaan.vercel.app
   ```
8. **Uji coba di browser:**
   - Buka URL Vercel Anda.
   - Login dengan akun admin/user yang sudah ada di sheet `Users` Spreadsheet Anda.
   - Pastikan seluruh data Pegawai & RHK tampil, bisa dicentang/edit/simpan, dan cek menu **Pengaturan** untuk penandatangan PDF.

> **Catatan Update Otomatis:** Setiap kali Anda mengubah kode lalu `git push` ke GitHub, Vercel akan otomatis melakukan *redeploy* dalam hitungan detik!

---

## Tahap 4 — Mengubah Aplikasi Menjadi File APK Android

Anda memiliki **3 pilihan cara** (urut dari yang paling mudah tanpa install software berat):

### Opsi 1 (Paling Mudah & Gratis di Cloud): Build APK Otomatis via GitHub Actions
Anda **tidak perlu install Android Studio** di komputer! Workflow `.github/workflows/build-android-apk.yml` sudah siap pakai di repository Anda:

1. Buka repository `ekinerja-kesiapsiagaan` di **GitHub**.
2. Klik tab **Actions** di menu atas repository.
3. Di sidebar kiri, klik workflow **Build Android APK (E-Kinerja)**.
4. Klik tombol **Run workflow** di sebelah kanan.
5. Pada kolom **URL Aplikasi Vercel Anda**, masukkan URL Vercel dari Tahap 3 (contoh: `https://ekinerja-kesiapsiagaan.vercel.app` tanpa garis miring di akhir).
6. Klik **Run workflow** dan tunggu ±3–5 menit hingga tanda centang hijau muncul.
7. Klik run yang selesai tersebut, gulir ke bawah ke bagian **Artifacts**, lalu klik **`E-Kinerja-Kesiapsiagaan-Android-APK`** untuk mengunduh file ZIP berisi `app-debug.apk`.
8. Ekstrak file ZIP, pindahkan `app-debug.apk` ke HP Android, lalu install *(aktifkan "Izinkan install dari sumber tidak dikenal / Unknown sources" jika diminta)*.

---

### Opsi 2 (Cepat & Mendukung Cetak PDF Native Chrome di HP): PWABuilder (TWA APK)
Karena aplikasi ini sudah dilengkapi `manifest.json`, `sw.js`, dan ikon PNG resmi, Anda bisa langsung membungkus URL Vercel menjadi APK/AAB siap Play Store:

1. Buka [pwabuilder.com](https://www.pwabuilder.com).
2. Masukkan URL Vercel Anda (contoh: `https://ekinerja-kesiapsiagaan.vercel.app`) lalu klik **Start**.
3. Setelah skor PWA tampil, klik **Package for Stores**.
4. Pilih platform **Android** → klik **Generate Package**.
5. Sesuaikan **Package ID** (mis. `go.id.basarnas.kesiapsiagaan.ekinerja`) dan **App Name** (`E-Kinerja Kesiapsiagaan`), lalu klik **Download Package**.
6. Ekstrak file ZIP yang diunduh — di dalamnya sudah tersedia file **`.apk`** siap install di Android dan **`.aab`** jika suatu saat ingin upload ke Google Play Store.
   - **Keunggulan Opsi 2:** Menggunakan mesin Chrome Android (TWA), sehingga fitur **Cetak PDF (`window.print()`)** langsung memunculkan dialog *Simpan sebagai PDF* bawaan Android, dan setiap update di Vercel otomatis ikut ter-update di aplikasi HP tanpa perlu install ulang APK!

---

### Opsi 3 (Build Lokal via Capacitor & Android Studio — Untuk Signed Release APK)
Jika Anda ingin membuat **Release APK bertanda tangan (keystore sendiri)** secara lokal di laptop:

1. Pastikan sudah terinstall **Node.js 20+**, **JDK 17**, dan **Android Studio**.
2. Edit file `public/config.js` dan isi URL Vercel Anda:
   ```js
   window.EKINERJA_CONFIG = {
     apiUrl: "https://ekinerja-kesiapsiagaan.vercel.app/api/gas"
   };
   ```
   *(Jangan lupa kembalikan ke `""` sebelum push ke GitHub jika ingin Vercel tetap memakai `/api/gas` relatif, atau biarkan URL Vercel penuh karena keduanya tetap valid).*
3. Jalankan perintah berikut di terminal dalam folder `ekinerja-app/`:
   ```bash
   npm install
   npx cap add android
   npx cap sync android
   ```
4. Untuk membuat **Debug APK** lewat terminal:
   ```bash
   cd android
   ./gradlew assembleDebug
   ```
   File APK akan muncul di: `android/app/build/outputs/apk/debug/app-debug.apk`.
5. Untuk membuat **Signed Release APK** lewat Android Studio:
   ```bash
   npx cap open android
   ```
   Di Android Studio, klik **Build → Generate Signed Bundle / APK → APK → Create new keystore → pilih release → Finish**.

---

## Troubleshooting Cepat

| Kendala | Penyebab & Solusi |
|---|---|
| Muncul error *"GAS mengembalikan halaman HTML"* | Deployment Web App GAS belum diatur ke **Who has access: Anyone (Siapa saja)**, atau URL `GAS_WEBAPP_URL` di Vercel belum berakhiran `/exec`. Perbaiki di GAS lalu **Deploy New version**. |
| Error *"GAS_WEBAPP_URL belum diatur di Vercel"* | Tambahkan Environment Variable `GAS_WEBAPP_URL` di **Vercel → Settings → Environment Variables**, lalu klik **Redeploy**. |
| Login berhasil tapi data kosong | Pastikan `gas/Code.gs` sudah di-deploy di project Apps Script yang terikat ke Spreadsheet database lama Anda (atau isi `SPREADSHEET_ID` di baris 25 `Code.gs`). |
| APK tidak mau diinstall di HP Android | Aktifkan izin **Install unknown apps** untuk File Manager/Chrome di Pengaturan Android. Jika sebelumnya sudah terinstall versi debug dengan signature berbeda, uninstall versi lama terlebih dahulu. |
