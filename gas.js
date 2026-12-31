/**
 * Vercel Serverless API Proxy untuk Google Apps Script (E-Kinerja V3.1)
 * Menghindari masalah CORS di Browser (Vercel) & WebView (APK Android),
 * serta menjaga URL deployment Google Apps Script tetap aman di Environment Variable Vercel.
 */

const DEFAULT_GAS_WEBAPP_URL = 'https://script.google.com/macros/s/AKfycbzaPK9s73_R2zWMBV76Z7cy-mvikWZul5XNJN3OhcmprhEriyihgQvlBbrZRVZPDwX9cg/exec';

module.exports = async function handler(req, res) {
  // Header CORS agar dapat diakses dari Vercel, Capacitor APK, maupun localhost
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  const gasUrl = String(process.env.GAS_WEBAPP_URL || DEFAULT_GAS_WEBAPP_URL).trim();
  if (!gasUrl) {
    return res.status(500).json({
      status: 'error',
      retryable: false,
      message: 'Environment variable GAS_WEBAPP_URL belum diatur di Vercel Project Settings.'
    });
  }

  try {
    let upstreamRes;

    if (req.method === 'GET') {
      const urlObj = new URL(gasUrl);
      const query = req.query || {};
      Object.keys(query).forEach((k) => {
        if (query[k] !== undefined && query[k] !== null) {
          urlObj.searchParams.set(k, String(query[k]));
        }
      });
      upstreamRes = await fetch(urlObj.toString(), {
        method: 'GET',
        redirect: 'follow'
      });
    } else if (req.method === 'POST') {
      const rawBody = typeof req.body === 'string'
        ? req.body
        : JSON.stringify(req.body || {});

      upstreamRes = await fetch(gasUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain;charset=utf-8'
        },
        body: rawBody,
        redirect: 'follow'
      });
    } else {
      return res.status(405).json({
        status: 'error',
        retryable: false,
        message: 'Metode HTTP tidak didukung.'
      });
    }

    const text = await upstreamRes.text();

    try {
      const json = JSON.parse(text);
      return res.status(200).json(json);
    } catch (parseErr) {
      // Biasanya terjadi jika Web App GAS belum di-deploy dengan akses "Anyone / Siapa saja"
      const isHtml = /^\s*</.test(text);
      return res.status(502).json({
        status: 'error',
        retryable: false,
        message: isHtml
          ? 'Google Apps Script mengembalikan halaman HTML (bukan JSON). Pastikan Web App GAS sudah di-deploy dengan akses "Who has access: Anyone (Siapa saja)" dan URL berakhiran /exec.'
          : 'Respons dari Google Apps Script bukan format JSON valid.'
      });
    }
  } catch (err) {
    return res.status(502).json({
      status: 'error',
      retryable: true,
      message: 'Gagal menghubungi server Google Apps Script: ' + (err && err.message ? err.message : String(err))
    });
  }
}
