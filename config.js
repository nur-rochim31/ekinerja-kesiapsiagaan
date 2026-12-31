/**
 * Konfigurasi Endpoint API E-Kinerja (Vercel & Android APK)
 *
 * - Saat di-deploy di Vercel: BIARKAN kosong (""), aplikasi otomatis memakai "/api/gas".
 * - Saat build APK Android dengan Capacitor: isi dengan URL Vercel Anda + "/api/gas", contoh:
 *   apiUrl: "https://ekinerja-kesiapsiagaan.vercel.app/api/gas"
 *   (Jika memakai GitHub Actions workflow di repo ini, nilai ini otomatis diisi dari input/secret VERCEL_URL.)
 */
window.EKINERJA_CONFIG = {
  apiUrl: ""
};
