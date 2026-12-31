/**
 * ============================================================================
 * E-KINERJA BACKEND SCRIPT (V3.1 - HARDENED, CACHE, MULTI-SHEET & AUTH)
 * DIREKTORAT KESIAPSIAGAAN - BASARNAS
 * ============================================================================
 * Perbaikan & Fitur Utama V3.1:
 * 1. Klasifikasi Pegawai vs RHK akurat di sheet periode/kustom (cek isi aktual
 *    + recordType, tidak lagi salah klasifikasi saat 1 sheet berisi campuran).
 * 2. Sheet kustom dari menu Manajemen Sheet otomatis terdeteksi & dibaca di
 *    getInitialData() berdasarkan struktur kolomnya.
 * 3. Penghapusan baris melestarikan referensi rumus relatif (menggunakan
 *    deleteRows bottom-to-top + re-read formula hasil penyesuaian Sheets).
 * 4. Keamanan sesi & endpoint:
 *    - doGet (?action=read / JSONP) & getInitialData() mewajibkan token sesi valid.
 *    - Pencabutan sesi instan (session revocation) saat user dihapus, dinonaktifkan,
 *      role berubah, atau password direset.
 *    - Validasi nama sheet case-insensitive & proteksi sheet "Users".
 *    - Proteksi formula injection mencakup awalan '=', '+', '-', '@', tab, CR.
 * 5. CacheService chunked (batas 100KB/entry) + auto invalidation + LockService fast-fail.
 * ============================================================================
 */

// Kosongkan ("") jika script terikat (bound) langsung ke Spreadsheet database yang sudah ada.
// Jika deploy sebagai standalone Apps Script, isi dengan ID Spreadsheet database lama Anda.
var SPREADSHEET_ID = "";

var CACHE_DATA_KEY = "ekinerja_data_v3";
var CACHE_DATA_TTL = 120; // 2 menit (dalam detik)
var CACHE_CHUNK_SIZE = 85000; // aman di bawah batas 100KB per key CacheService
var SESSION_PREFIX = "ekinerja_sess_";
var REVOKED_PREFIX = "ekinerja_revoked_";
var SESSION_TTL = 21600; // 6 jam (maksimum GAS CacheService)
var PASSWORD_SALT = "EKINERJA_BASARNAS_KESIAPSIAGAAN_V3";

var PEGAWAI_SHEET_ALIASES = ["Pegawai", "PEGAWAI", "Data Pegawai", "pegawai"];
var RHK_SHEET_ALIASES = ["RHK", "rhk", "Capaian RHK", "Data RHK"];
var USERS_SHEET_NAME = "Users";
var PERIOD_SHEET_NAMES = [
  "TW I", "TW II", "TW III", "TW IV", "FINAL",
  "Triwulan I", "Triwulan II", "Triwulan III", "Triwulan IV"
];
var CORE_PROTECTED_SHEETS = ["pegawai", "rhk", "users"];
var INTERNAL_META_KEYS = {
  "_sourceSheet": true,
  "_rowIndex": true,
  "_recordType": true,
  "_isFormula": true,
  "_sheetType": true
};

var SETTINGS_PDF_SIG_KEY = "ekinerja_pdf_signatories_v1";

function getTargetSpreadsheet() {
  if (SPREADSHEET_ID && String(SPREADSHEET_ID).trim() !== "") {
    return SpreadsheetApp.openById(String(SPREADSHEET_ID).trim());
  }
  return SpreadsheetApp.getActiveSpreadsheet();
}

function normalizePdfSignatories(raw) {
  var src = raw || {};
  var dir = src.direktur || {};
  var ketua = src.ketuaPokja || {};
  return {
    direktur: {
      nama: String(dir.nama || "").trim(),
      nip: String(dir.nip || "").trim(),
      pangkat: String(dir.pangkat || "").trim(),
      jabatan: String(dir.jabatan || "").trim()
    },
    ketuaPokja: {
      nama: String(ketua.nama || "").trim(),
      nip: String(ketua.nip || "").trim(),
      pangkat: String(ketua.pangkat || "").trim(),
      jabatan: String(ketua.jabatan || "").trim()
    }
  };
}

function getPdfSignatoriesSetting() {
  try {
    var raw = PropertiesService.getScriptProperties().getProperty(SETTINGS_PDF_SIG_KEY);
    if (!raw) return normalizePdfSignatories({});
    return normalizePdfSignatories(JSON.parse(raw));
  } catch (err) {
    return normalizePdfSignatories({});
  }
}

function savePdfSignatoriesSetting(data) {
  try {
    var clean = normalizePdfSignatories(data);
    PropertiesService.getScriptProperties().setProperty(SETTINGS_PDF_SIG_KEY, JSON.stringify(clean));
    return { status: "success", message: "Pengaturan penandatangan PDF berhasil disimpan.", pdfSignatories: clean };
  } catch (err) {
    return { status: "error", retryable: false, message: "Gagal menyimpan pengaturan: " + err.toString() };
  }
}

// ============================================================================
// HTTP ENTRY POINTS
// ============================================================================

function jsonOrJsonpResponse(obj, callbackParam) {
  var jsonString = JSON.stringify(obj);
  if (callbackParam) {
    var cb = String(callbackParam).trim();
    if (!/^[a-zA-Z0-9_$]+$/.test(cb)) {
      return ContentService.createTextOutput(
        JSON.stringify({ status: "error", message: "Parameter callback tidak valid." })
      ).setMimeType(ContentService.MimeType.JSON);
    }
    return ContentService.createTextOutput(cb + "(" + jsonString + ");")
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(jsonString)
    .setMimeType(ContentService.MimeType.JSON);
}

function doGet(e) {
  var params = (e && e.parameter) ? e.parameter : {};
  if (params.action === "read" || params.format === "json" || params.callback) {
    var token = String(params.token || "").trim();
    var session = getSessionByToken(token);
    if (!session) {
      return jsonOrJsonpResponse({
        status: "error",
        code: "AUTH_INVALID",
        message: "Akses ditolak. Token sesi yang valid diperlukan."
      }, params.callback);
    }

    var forceRefresh = params.force === "1" || params.force === "true";
    var data = getInitialData(forceRefresh, token);
    return jsonOrJsonpResponse(data, params.callback);
  }

  try {
    return HtmlService.createHtmlOutputFromFile("Index")
      .setTitle("E-Kinerja DIREKTORAT KESIAPSIAGAAN")
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
      .addMetaTag("viewport", "width=device-width, initial-scale=1");
  } catch (err) {
    return ContentService.createTextOutput(
      JSON.stringify({ status: "error", message: "Halaman Index tidak ditemukan." })
    ).setMimeType(ContentService.MimeType.JSON);
  }
}

function doPost(e) {
  try {
    var payload = (e && e.postData && e.postData.contents) ? e.postData.contents : "{}";
    var result = processDataAction(payload);
    return ContentService.createTextOutput(JSON.stringify(result))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(
      JSON.stringify({ status: "error", retryable: false, message: err.toString() })
    ).setMimeType(ContentService.MimeType.JSON);
  }
}

// ============================================================================
// CACHE SERVICE (CHUNKED JSON)
// ============================================================================

function cacheGetJson(baseKey) {
  try {
    var cache = CacheService.getScriptCache();
    var metaRaw = cache.get(baseKey + "_meta");
    if (!metaRaw) return null;

    var meta = JSON.parse(metaRaw);
    if (!meta || !meta.chunks) return null;

    var keys = [];
    for (var i = 0; i < meta.chunks; i++) {
      keys.push(baseKey + "_c" + i);
    }
    var parts = cache.getAll(keys);
    var combined = "";
    for (var j = 0; j < keys.length; j++) {
      if (!parts || typeof parts[keys[j]] !== "string") return null;
      combined += parts[keys[j]];
    }
    return JSON.parse(combined);
  } catch (err) {
    return null;
  }
}

function cachePutJson(baseKey, obj, ttlSeconds) {
  try {
    var cache = CacheService.getScriptCache();
    var str = JSON.stringify(obj);
    var chunks = [];
    for (var i = 0; i < str.length; i += CACHE_CHUNK_SIZE) {
      chunks.push(str.substring(i, i + CACHE_CHUNK_SIZE));
    }
    // Batasi maksimal ~20 chunk (~1.7MB) agar tidak menghabiskan kuota cache
    if (chunks.length > 20) return false;

    var payload = {};
    for (var j = 0; j < chunks.length; j++) {
      payload[baseKey + "_c" + j] = chunks[j];
    }
    payload[baseKey + "_meta"] = JSON.stringify({ chunks: chunks.length, savedAt: new Date().toISOString() });
    cache.putAll(payload, ttlSeconds || CACHE_DATA_TTL);
    return true;
  } catch (err) {
    return false;
  }
}

function invalidateDataCache() {
  try {
    var cache = CacheService.getScriptCache();
    var metaRaw = cache.get(CACHE_DATA_KEY + "_meta");
    var keysToRemove = [CACHE_DATA_KEY + "_meta"];
    if (metaRaw) {
      var meta = JSON.parse(metaRaw);
      if (meta && meta.chunks) {
        for (var i = 0; i < meta.chunks; i++) {
          keysToRemove.push(CACHE_DATA_KEY + "_c" + i);
        }
      }
    }
    cache.removeAll(keysToRemove);
  } catch (err) {
    // Abaikan error pembersihan cache
  }
}

// ============================================================================
// AUTHENTICATION & USER MANAGEMENT
// ============================================================================

function hashPassword(plainPassword) {
  var raw = String(PASSWORD_SALT + ":" + String(plainPassword || ""));
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, raw, Utilities.Charset.UTF_8);
  var hex = "";
  for (var i = 0; i < bytes.length; i++) {
    var b = (bytes[i] < 0 ? bytes[i] + 256 : bytes[i]).toString(16);
    if (b.length === 1) b = "0" + b;
    hex += b;
  }
  return "sha256:" + hex;
}

function ensureUsersSheet(ss) {
  var sheet = findSheetCaseInsensitive(ss, USERS_SHEET_NAME);
  if (!sheet) {
    sheet = ss.insertSheet(USERS_SHEET_NAME);
    var headers = ["id", "username", "passwordHash", "nama", "role", "jabatan", "unit", "status", "updatedAt"];
    var now = new Date().toISOString();
    var seedRows = [
      headers,
      ["usr_admin_default", "admin", hashPassword("1234"), "Administrator PIC", "admin", "PIC E-Kinerja", "Direktorat Kesiapsiagaan", "aktif", now],
      ["usr_user_default", "user", hashPassword("1234"), "User Pokja E-Kinerja", "user", "Anggota Pokja", "Direktorat Kesiapsiagaan", "aktif", now]
    ];
    sheet.getRange(1, 1, seedRows.length, headers.length).setValues(seedRows);
  }
  return sheet;
}

function readAllUsersRaw(ss) {
  var sheet = ensureUsersSheet(ss);
  var lastRow = sheet.getLastRow();
  var lastCol = sheet.getLastColumn();
  if (lastRow <= 1 || lastCol === 0) return [];
  var values = sheet.getRange(1, 1, lastRow, lastCol).getValues();
  var headers = values[0].map(function(h) { return String(h || "").trim(); });
  var users = [];
  for (var r = 1; r < values.length; r++) {
    var row = values[r];
    if (isRowEmpty(row)) continue;
    var obj = {};
    for (var c = 0; c < headers.length; c++) {
      if (!headers[c]) continue;
      obj[headers[c]] = row[c] instanceof Date ? row[c].toISOString() : row[c];
    }
    if (!obj.id) obj.id = "usr_row_" + (r + 1);
    obj._rowIndex = r + 1;
    obj.role = String(obj.role || "user").toLowerCase();
    obj.status = String(obj.status || "aktif").toLowerCase();
    users.push(obj);
  }
  return users;
}

function sanitizeUserForClient(u) {
  return {
    id: String(u.id || ""),
    username: String(u.username || ""),
    nama: String(u.nama || u.username || ""),
    role: String(u.role || "user").toLowerCase(),
    jabatan: String(u.jabatan || ""),
    unit: String(u.unit || "Direktorat Kesiapsiagaan"),
    status: String(u.status || "aktif").toLowerCase(),
    updatedAt: String(u.updatedAt || "")
  };
}

function revokeUserSessions(userId) {
  if (!userId) return;
  try {
    CacheService.getScriptCache().put(
      REVOKED_PREFIX + String(userId),
      String(new Date().getTime()),
      SESSION_TTL
    );
  } catch (err) {
    // Abaikan error cache
  }
}

function getSessionByToken(token) {
  if (!token) return null;
  try {
    var cache = CacheService.getScriptCache();
    var sessKey = SESSION_PREFIX + String(token);
    var raw = cache.get(sessKey);
    if (!raw) return null;

    var session = JSON.parse(raw);
    if (!session || !session.id) return null;

    // Cek apakah sesi user sudah dicabut (hapus/nonaktif/ubah role/reset password)
    var revokedAtRaw = cache.get(REVOKED_PREFIX + String(session.id));
    if (revokedAtRaw) {
      var revokedAt = Number(revokedAtRaw) || 0;
      var issuedAt = Number(session.issuedAt) || 0;
      if (revokedAt >= issuedAt) {
        cache.remove(sessKey);
        return null;
      }
    }
    return session;
  } catch (err) {
    return null;
  }
}

function requireAdminSession(token) {
  var session = getSessionByToken(token);
  if (!session || session.role !== "admin") {
    return null;
  }
  return session;
}

function authenticateUser(username, password) {
  try {
    var uName = String(username || "").trim().toLowerCase();
    var pwd = String(password || "");
    if (!uName || !pwd) {
      return { status: "error", message: "Username dan password wajib diisi." };
    }

    var ss = getTargetSpreadsheet();
    var users = readAllUsersRaw(ss);
    var matched = null;
    for (var i = 0; i < users.length; i++) {
      if (String(users[i].username || "").trim().toLowerCase() === uName) {
        matched = users[i];
        break;
      }
    }

    if (!matched) {
      return { status: "error", message: "Username atau password salah!" };
    }
    if (String(matched.status || "aktif").toLowerCase() !== "aktif") {
      return { status: "error", message: "Akun Anda berstatus nonaktif. Hubungi Administrator." };
    }

    var storedHash = String(matched.passwordHash || "");
    var incomingHash = hashPassword(pwd);
    var isValid = false;

    if (storedHash.indexOf("sha256:") === 0) {
      isValid = (storedHash === incomingHash);
    } else if (storedHash === pwd && pwd !== "") {
      // Auto-upgrade password plain text di sheet ke SHA-256
      isValid = true;
      var uSheet = ensureUsersSheet(ss);
      var headers = uSheet.getRange(1, 1, 1, uSheet.getLastColumn()).getValues()[0].map(function(h) { return String(h || "").trim(); });
      var pwdCol = headers.indexOf("passwordHash");
      if (pwdCol > -1 && matched._rowIndex) {
        uSheet.getRange(matched._rowIndex, pwdCol + 1).setValue(incomingHash);
      }
    }

    if (!isValid) {
      return { status: "error", message: "Username atau password salah!" };
    }

    var safeUser = sanitizeUserForClient(matched);
    var sessionPayload = sanitizeUserForClient(matched);
    sessionPayload.issuedAt = new Date().getTime();

    var token = Utilities.getUuid().replace(/-/g, "") + Utilities.getUuid().replace(/-/g, "").substring(0, 8);
    CacheService.getScriptCache().put(SESSION_PREFIX + token, JSON.stringify(sessionPayload), SESSION_TTL);

    return { status: "success", user: safeUser, token: token };
  } catch (err) {
    return { status: "error", message: "Gagal autentikasi: " + err.toString() };
  }
}

function logoutUser(token) {
  try {
    if (token) CacheService.getScriptCache().remove(SESSION_PREFIX + String(token));
    return { status: "success" };
  } catch (err) {
    return { status: "success" };
  }
}

function getUsers(token) {
  try {
    var session = requireAdminSession(token);
    if (!session) {
      return { status: "error", code: "AUTH_INVALID", message: "Akses ditolak. Khusus Administrator." };
    }
    var ss = getTargetSpreadsheet();
    var users = readAllUsersRaw(ss).map(sanitizeUserForClient);
    return { status: "success", users: users };
  } catch (err) {
    return { status: "error", message: err.toString(), users: [] };
  }
}

// ============================================================================
// READ DATA (CACHE FIRST + SINGLE getSheets() CALL + CUSTOM SHEET SUPPORT)
// ============================================================================

function getInitialData(forceRefresh, token) {
  try {
    // Wajibkan sesi valid (admin maupun user)
    var session = getSessionByToken(token);
    if (!session) {
      return {
        status: "error",
        code: "AUTH_INVALID",
        message: "Sesi tidak valid atau telah berakhir. Silakan login ulang.",
        pegawai: [],
        rhk: [],
        sheets: [],
        meta: { cachedAt: new Date().toISOString(), fromCache: false, ttlSeconds: CACHE_DATA_TTL }
      };
    }

    if (!forceRefresh) {
      var cached = cacheGetJson(CACHE_DATA_KEY);
      if (cached && cached.status === "success") {
        cached.meta = cached.meta || {};
        cached.meta.fromCache = true;
        cached.pdfSignatories = getPdfSignatoriesSetting();
        return cached;
      }
    }

    var ss = getTargetSpreadsheet();
    var allSheets = ss.getSheets();

    var pegawaiData = [];
    var rhkData = [];
    var sheetsInfo = [];

    var pegawaiSet = toLowerSet(PEGAWAI_SHEET_ALIASES);
    var rhkSet = toLowerSet(RHK_SHEET_ALIASES);
    var periodSet = toLowerSet(PERIOD_SHEET_NAMES);

    for (var s = 0; s < allSheets.length; s++) {
      var sheetObj = allSheets[s];
      var sName = sheetObj.getName();
      var sNameTrim = sName.trim();
      var sNameLower = sNameTrim.toLowerCase();

      // Jangan kirim sheet Users ke payload dashboard
      if (sNameLower === USERS_SHEET_NAME.toLowerCase()) continue;

      var isPegawaiSheet = Boolean(pegawaiSet[sNameLower]);
      var isRhkSheet = Boolean(rhkSet[sNameLower]);
      var isPeriodSheet = Boolean(periodSet[sNameLower]);

      // Deteksi otomatis sheet kustom (mis. dibuat lewat Manajemen Sheet) berdasarkan header kolomnya
      var customDetectedType = null;
      if (!isPegawaiSheet && !isRhkSheet && !isPeriodSheet) {
        customDetectedType = detectCustomSheetType(sheetObj);
        if (!customDetectedType) {
          sheetsInfo.push({
            name: sName,
            type: "other",
            rowCount: Math.max(0, sheetObj.getLastRow() - 1),
            hasIdCol: false
          });
          continue;
        }
      }

      var normalizedPeriod = isPeriodSheet
        ? sNameTrim.toUpperCase().replace("TRIWULAN", "TW").replace(/\s+/g, " ").trim()
        : null;

      var forcedType = isPegawaiSheet ? "pegawai" : (isRhkSheet ? "rhk" : null);
      var readResult = readRowsFromSheet(sheetObj, normalizedPeriod, forcedType);
      var sheetTypeLabel = isPegawaiSheet
        ? "pegawai"
        : (isRhkSheet ? "rhk" : (isPeriodSheet ? "period" : customDetectedType));

      sheetsInfo.push({
        name: sName,
        type: sheetTypeLabel,
        isCustom: Boolean(customDetectedType),
        rowCount: readResult.rows.length,
        hasIdCol: readResult.hasIdCol
      });

      for (var r = 0; r < readResult.rows.length; r++) {
        var item = readResult.rows[r];
        var resolvedType = forcedType || classifyRecordRow(item, readResult.headerMeta);
        item._recordType = resolvedType;
        if (resolvedType === "rhk") {
          rhkData.push(item);
        } else {
          pegawaiData.push(item);
        }
      }
    }

    var result = {
      status: "success",
      pegawai: pegawaiData,
      rhk: rhkData,
      sheets: sheetsInfo,
      pdfSignatories: getPdfSignatoriesSetting(),
      meta: {
        cachedAt: new Date().toISOString(),
        fromCache: false,
        ttlSeconds: CACHE_DATA_TTL
      }
    };

    cachePutJson(CACHE_DATA_KEY, result, CACHE_DATA_TTL);
    return result;
  } catch (error) {
    return {
      status: "error",
      message: error.toString(),
      pegawai: [],
      rhk: [],
      sheets: [],
      pdfSignatories: getPdfSignatoriesSetting(),
      meta: { cachedAt: new Date().toISOString(), fromCache: false, ttlSeconds: CACHE_DATA_TTL }
    };
  }
}

// ============================================================================
// WRITE / DELETE / USER / SHEET ACTIONS (AUTO-ROUTING + FAST LOCK)
// ============================================================================

function processDataAction(payload) {
  var requestData;
  try {
    requestData = typeof payload === "string" ? JSON.parse(payload) : (payload || {});
  } catch (parseErr) {
    return { status: "error", retryable: false, message: "Format payload JSON tidak valid." };
  }

  var action = String(requestData.action || "").trim();
  var token = requestData.token || "";

  // Dukungan aksi auth & read via doPost (untuk Vercel / Android APK / HTTP POST)
  if (action === "login") {
    var d = requestData.data || requestData;
    return authenticateUser(d.username, d.password);
  }
  if (action === "logout") {
    return logoutUser(token);
  }
  if (action === "read") {
    var forceFlag = Boolean(requestData.force || (requestData.data && requestData.data.force));
    return getInitialData(forceFlag, token);
  }
  if (action === "get_users") {
    return getUsers(token);
  }

  // Simpan pengaturan penandatangan PDF (PropertiesService — tidak mengubah database Spreadsheet)
  if (action === "save_pdf_settings") {
    if (!requireAdminSession(token)) {
      return { status: "error", retryable: false, code: "AUTH_INVALID", message: "Akses ditolak. Khusus Administrator." };
    }
    return savePdfSignatoriesSetting(requestData.data || {});
  }

  // Clear cache tidak membutuhkan lock panjang, tapi tetap cek admin
  if (action === "clear_cache") {
    if (!requireAdminSession(token)) {
      return { status: "error", retryable: false, code: "AUTH_INVALID", message: "Sesi admin tidak valid." };
    }
    invalidateDataCache();
    return { status: "success", message: "Cache berhasil dibersihkan.", timestamp: new Date().toISOString() };
  }

  var session = requireAdminSession(token);
  if (!session) {
    return {
      status: "error",
      retryable: false,
      code: "AUTH_INVALID",
      message: "Akses ditolak atau sesi Administrator telah berakhir. Silakan login ulang."
    };
  }

  var lock = LockService.getScriptLock();
  try {
    var gotLock = lock.tryLock(8000);
    if (!gotLock) {
      return {
        status: "error",
        retryable: true,
        code: "LOCK_BUSY",
        message: "Server sedang sibuk memproses antrean lain. Data akan dicoba ulang otomatis."
      };
    }

    var ss = getTargetSpreadsheet();

    // Aksi Manajemen Sheet (Admin)
    if (action === "create_sheet" || action === "delete_sheet") {
      var sheetRes = handleSheetAdminAction(ss, action, requestData);
      if (sheetRes.status === "success") {
        SpreadsheetApp.flush();
        invalidateDataCache();
      }
      return sheetRes;
    }

    // Aksi Manajemen User (Admin)
    if (action === "save_user" || action === "update_user" || action === "delete_user" || action === "reset_password") {
      return handleUserAdminAction(ss, action, requestData.data || {}, session);
    }

    // Normalisasi ke array item untuk batch atau single action
    var items = [];
    if (action === "save_batch") {
      items = Array.isArray(requestData.items) ? requestData.items : [];
    } else if (action) {
      items = [{
        action: action,
        type: requestData.type,
        data: requestData.data || {}
      }];
    } else {
      return { status: "error", retryable: false, message: "Aksi tidak dikenali." };
    }

    if (items.length === 0) {
      return { status: "success", message: "Tidak ada item untuk diproses.", processed: 0 };
    }

    // Cache referensi sheet sekali per lock
    var allSheets = ss.getSheets();
    var sheetMap = {};
    for (var s = 0; s < allSheets.length; s++) {
      sheetMap[allSheets[s].getName()] = allSheets[s];
    }

    // Kelompokkan item berdasarkan target sheet agar setiap edit/hapus langsung mengenai sheet sumbernya
    var grouped = {};
    var processedCount = 0;
    var defaultPegawaiSheet = findSheetNameInList(allSheets, PEGAWAI_SHEET_ALIASES) || "Pegawai";
    var defaultRhkSheet = findSheetNameInList(allSheets, RHK_SHEET_ALIASES) || "RHK";

    for (var i = 0; i < items.length; i++) {
      var rawItem = items[i];
      if (!rawItem) continue;
      var iAction = String(rawItem.action || "").trim();
      var iData = rawItem.data || {};
      var iType = String(rawItem.type || iData._recordType || "").toLowerCase();

      // Normalisasi tipe dari nama aksi (mendukung save_*, update_*, delete)
      if (!iType) {
        if (iAction.indexOf("pegawai") > -1) iType = "pegawai";
        else if (iAction.indexOf("rhk") > -1) iType = "rhk";
        else iType = "pegawai";
      }

      // Validasi aksi yang diizinkan
      var isAllowed = (
        iAction === "save_pegawai" ||
        iAction === "update_pegawai" ||
        iAction === "save_rhk" ||
        iAction === "update_rhk" ||
        iAction === "delete"
      );
      if (!isAllowed) continue;

      // Tentukan target sheet: prioritaskan _sourceSheet bila tersedia (termasuk sheet TW I–IV / FINAL / kustom)
      var requestedSheet = String(iData._sourceSheet || rawItem._sourceSheet || "").trim();
      var targetSheetName;
      if (requestedSheet && requestedSheet.toLowerCase() !== USERS_SHEET_NAME.toLowerCase()) {
        targetSheetName = requestedSheet;
      } else {
        targetSheetName = (iType === "rhk") ? defaultRhkSheet : defaultPegawaiSheet;
      }

      if (!grouped[targetSheetName]) {
        grouped[targetSheetName] = { defaultType: iType, items: [] };
      }
      grouped[targetSheetName].items.push({
        action: iAction,
        type: iType,
        data: iData,
        sourceRowIndex: iData._rowIndex || rawItem._rowIndex || null
      });
      processedCount++;
    }

    var sheetNames = Object.keys(grouped);
    for (var g = 0; g < sheetNames.length; g++) {
      var name = sheetNames[g];
      processBatchOptimized(ss, sheetMap, name, grouped[name].defaultType, grouped[name].items);
    }

    SpreadsheetApp.flush();
    invalidateDataCache();

    return {
      status: "success",
      processed: processedCount,
      message: "Data berhasil disimpan (" + processedCount + " perubahan).",
      timestamp: new Date().toISOString()
    };
  } catch (error) {
    return {
      status: "error",
      retryable: true,
      message: error.toString()
    };
  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
}

// ============================================================================
// IN-MEMORY BATCH PROCESSOR (DATA-LOSS SAFE + FORMULA SAFE + DELETE-ROW SAFE)
// ============================================================================

function processBatchOptimized(ss, sheetMap, targetSheetName, defaultType, items) {
  if (!items || items.length === 0) return;

  var sheet = sheetMap[targetSheetName] || ss.getSheetByName(targetSheetName);
  var defaultHeaders = defaultType === "rhk"
    ? ["id", "periode", "tahun", "nama", "nip", "jabatan", "rhkIntervensi", "rhkIndividu", "target", "realisasi"]
    : ["id", "periode", "tahun", "nama", "nip", "jabatan", "skp", "renAksi", "eviden", "upload"];

  var isNewSheet = false;
  if (!sheet) {
    sheet = ss.insertSheet(targetSheetName);
    sheetMap[targetSheetName] = sheet;
    isNewSheet = true;
  }

  var values;
  var formulas;
  var oldLastRow = 0;
  var oldLastCol = 0;

  if (isNewSheet || sheet.getLastRow() === 0) {
    values = [defaultHeaders.slice()];
    formulas = [defaultHeaders.map(function() { return ""; })];
    oldLastRow = 0;
    oldLastCol = defaultHeaders.length;
  } else {
    // Selalu baca mulai dari (1,1) agar indeks baris 100% selaras dengan _rowIndex
    oldLastRow = sheet.getLastRow();
    oldLastCol = Math.max(1, sheet.getLastColumn());
    var range = sheet.getRange(1, 1, oldLastRow, oldLastCol);
    values = range.getValues();
    formulas = range.getFormulas();
  }

  var originalRowCount = values.length;

  // 1. Trim seluruh header eksisting dan bangun index
  var headers = values[0].map(function(h) { return String(h || "").trim(); });
  var idIndex = headers.indexOf("id");

  // Pastikan sheet yang diedit memiliki kolom "id" agar edit/hapus berikutnya stabil
  // Tambahkan di AKHIR kolom (push) agar indeks kolom & referensi rumus eksisting tidak bergeser
  if (idIndex === -1) {
    idIndex = headers.length;
    headers.push("id");
    for (var rFix = 1; rFix < values.length; rFix++) {
      // Jangan isi ID pada baris yang sepenuhnya kosong
      values[rFix].push(isRowEmpty(values[rFix]) ? "" : (targetSheetName + "_row_" + rFix));
      formulas[rFix].push("");
    }
    formulas[0].push("");
  }

  // 2. Tambahkan kolom baru jika ada field non-internal baru dari item
  for (var i = 0; i < items.length; i++) {
    var itm = items[i];
    if (itm.action === "delete" || !itm.data) continue;
    for (var key in itm.data) {
      if (!itm.data.hasOwnProperty(key)) continue;
      if (INTERNAL_META_KEYS[key]) continue;
      var cleanKey = String(key).trim();
      if (!cleanKey) continue;
      if (headers.indexOf(cleanKey) === -1) {
        headers.push(cleanKey);
      }
    }
  }

  // Pastikan seluruh baris punya panjang kolom sama dengan headers
  // (tanpa menambah kolom ekstra seperti recordType agar struktur sheet database lama tetap utuh)
  values[0] = headers;
  for (var rPad = 1; rPad < values.length; rPad++) {
    while (values[rPad].length < headers.length) values[rPad].push("");
    while (formulas[rPad].length < headers.length) formulas[rPad].push("");
  }
  while (formulas[0].length < headers.length) formulas[0].push("");

  // Pastikan setiap baris eksisting non-kosong punya id untuk lookup O(1)
  var idToRowIndex = Object.create(null);
  for (var rIdx = 1; rIdx < values.length; rIdx++) {
    if (isRowEmpty(values[rIdx])) continue;
    var existingId = String(values[rIdx][idIndex] || "").trim();
    if (!existingId) {
      existingId = targetSheetName + "_row_" + rIdx;
      values[rIdx][idIndex] = existingId;
    }
    idToRowIndex[existingId] = rIdx;
  }

  // Tandai baris yang akan dihapus & pelacakan cell yang dimodifikasi
  var deletedRowSet = Object.create(null);
  var dirtyCellMap = Object.create(null); // "row:col" -> true

  // 3. Terapkan setiap item secara berurutan (O(1) per lookup)
  for (var k = 0; k < items.length; k++) {
    var item = items[k];
    var act = item.action;
    var data = item.data || {};
    var targetId = String(data.id || "").trim();

    if (act === "delete") {
      var delIdx = targetId ? idToRowIndex[targetId] : undefined;
      if (delIdx === undefined && item.sourceRowIndex) {
        var candidate = Number(item.sourceRowIndex) - 1; // 1-based row -> 0-based values index
        if (candidate >= 1 && candidate < values.length) delIdx = candidate;
      }
      if (delIdx !== undefined) {
        deletedRowSet[delIdx] = true;
        if (targetId) delete idToRowIndex[targetId];
      }
      continue;
    }

    if (!targetId) {
      targetId = new Date().getTime().toString() + "_" + k;
      data.id = targetId;
    }

    var rowIdx = idToRowIndex[targetId];
    if (rowIdx === undefined && act.indexOf("update") === 0 && item.sourceRowIndex) {
      var candIdx = Number(item.sourceRowIndex) - 1;
      if (candIdx >= 1 && candIdx < values.length && !deletedRowSet[candIdx]) {
        rowIdx = candIdx;
        values[rowIdx][idIndex] = targetId;
        idToRowIndex[targetId] = rowIdx;
      }
    }

    if (rowIdx !== undefined && !deletedRowSet[rowIdx]) {
      // Update baris eksisting
      for (var h = 0; h < headers.length; h++) {
        var hName = headers[h];
        if (hName === "id") {
          values[rowIdx][h] = targetId;
          continue;
        }
        if (data.hasOwnProperty(hName)) {
          var incomingVal = sanitizeCellValue(data[hName]);
          // Jika cell berisi rumus & nilai yang dikirim sama dengan hasil evaluasi saat ini (tidak diubah user), pertahankan rumusnya
          if (formulas[rowIdx][h] && String(incomingVal) === String(values[rowIdx][h])) {
            continue;
          }
          values[rowIdx][h] = incomingVal;
          dirtyCellMap[rowIdx + ":" + h] = true;
        }
      }
    } else {
      // Buat baris baru (dan daftarkan ke idToRowIndex agar duplikat dalam 1 batch ikut ter-update)
      var newRow = new Array(headers.length);
      var newFormulaRow = new Array(headers.length);
      for (var hc = 0; hc < headers.length; hc++) {
        var colName = headers[hc];
        newFormulaRow[hc] = "";
        if (colName === "id") {
          newRow[hc] = targetId;
        } else if (data.hasOwnProperty(colName)) {
          newRow[hc] = sanitizeCellValue(data[colName]);
          dirtyCellMap[values.length + ":" + hc] = true;
        } else {
          newRow[hc] = "";
        }
      }
      idToRowIndex[targetId] = values.length;
      values.push(newRow);
      formulas.push(newFormulaRow);
    }
  }

  // 4. Tangani penghapusan baris asli: gunakan deleteRows HANYA jika ada baris di bawahnya
  //    yang benar-benar mengandung rumus agar referensi rumus ikut bergeser otomatis tanpa
  //    mengganggu format/struktur sheet lama yang tidak memakai rumus.
  var deletedOriginalSheetRows = [];
  var earliestDeletedIdx = -1;
  for (var dr = 1; dr < originalRowCount; dr++) {
    if (deletedRowSet[dr]) {
      if (earliestDeletedIdx === -1) earliestDeletedIdx = dr;
      deletedOriginalSheetRows.push(dr + 1); // 1-based sheet row
    }
  }

  var hasFormulaBelowDeleted = false;
  if (earliestDeletedIdx > -1) {
    for (var rf = earliestDeletedIdx + 1; rf < originalRowCount && !hasFormulaBelowDeleted; rf++) {
      if (deletedRowSet[rf]) continue;
      for (var cf = 0; cf < formulas[rf].length; cf++) {
        if (formulas[rf][cf]) {
          hasFormulaBelowDeleted = true;
          break;
        }
      }
    }
  }

  var adjustedFormulas = null;
  var remainingOriginalDataRows = (originalRowCount - 1) - deletedOriginalSheetRows.length;
  if (hasFormulaBelowDeleted && deletedOriginalSheetRows.length > 0 && oldLastRow > 1 && remainingOriginalDataRows > 0) {
    deletedOriginalSheetRows.sort(function(a, b) { return b - a; });
    var runEnd = deletedOriginalSheetRows[0];
    var runLen = 1;
    var runs = [];
    for (var ri = 1; ri < deletedOriginalSheetRows.length; ri++) {
      if (deletedOriginalSheetRows[ri] === runEnd - runLen) {
        runLen++;
      } else {
        runs.push({ start: runEnd - runLen + 1, count: runLen });
        runEnd = deletedOriginalSheetRows[ri];
        runLen = 1;
      }
    }
    runs.push({ start: runEnd - runLen + 1, count: runLen });

    var deletedViaApi = true;
    var frozenRows = typeof sheet.getFrozenRows === "function" ? sheet.getFrozenRows() : 0;
    for (var rn = 0; rn < runs.length; rn++) {
      var startRow = runs[rn].start;
      var count = runs[rn].count;
      if (startRow >= 2 && startRow <= sheet.getLastRow()) {
        var safeCount = Math.min(count, sheet.getLastRow() - startRow + 1);
        var maxRows = typeof sheet.getMaxRows === "function" ? sheet.getMaxRows() : sheet.getLastRow();
        if (safeCount > 0 && (maxRows - safeCount) >= Math.max(2, frozenRows + 1)) {
          sheet.deleteRows(startRow, safeCount);
        } else {
          deletedViaApi = false;
        }
      }
    }

    if (deletedViaApi) {
      var postDelLastRow = sheet.getLastRow();
      var postDelLastCol = Math.max(1, sheet.getLastColumn());
      if (postDelLastRow > 0) {
        adjustedFormulas = sheet.getRange(1, 1, postDelLastRow, postDelLastCol).getFormulas();
      }
      oldLastRow = postDelLastRow;
    }
  }

  // 5. Susun finalValues dengan mempertahankan formula asli / formula yang telah disesuaikan
  var finalValues = [headers];
  var survivingNewIdx = 1;
  for (var rv = 1; rv < values.length; rv++) {
    if (deletedRowSet[rv]) continue;
    var outRow = values[rv].slice();
    var isOriginalSurvivingRow = rv < originalRowCount;

    for (var fc = 0; fc < headers.length; fc++) {
      if (dirtyCellMap[rv + ":" + fc]) continue;
      if (adjustedFormulas && isOriginalSurvivingRow) {
        if (survivingNewIdx < adjustedFormulas.length && fc < adjustedFormulas[survivingNewIdx].length && adjustedFormulas[survivingNewIdx][fc]) {
          outRow[fc] = adjustedFormulas[survivingNewIdx][fc];
        }
      } else if (formulas[rv][fc]) {
        outRow[fc] = formulas[rv][fc];
      }
    }
    finalValues.push(outRow);
    survivingNewIdx++;
  }

  // 6. Data-loss-safe write: timpa langsung tanpa clearContent terlebih dahulu
  sheet.getRange(1, 1, finalValues.length, headers.length).setValues(finalValues);

  // Hapus hanya baris berlebih di bawah hasil akhir jika jumlah baris menyusut
  if (oldLastRow > finalValues.length) {
    var clearCols = Math.max(oldLastCol, headers.length);
    sheet.getRange(finalValues.length + 1, 1, oldLastRow - finalValues.length, clearCols).clearContent();
  }
}

// ============================================================================
// ADMIN HANDLERS: USER MANAGEMENT & SHEET MANAGEMENT
// ============================================================================

function handleUserAdminAction(ss, action, data, actorSession) {
  var sheet = ensureUsersSheet(ss);
  var lastRow = sheet.getLastRow();
  var lastCol = Math.max(1, sheet.getLastColumn());
  var values = sheet.getRange(1, 1, lastRow, lastCol).getValues();
  var headers = values[0].map(function(h) { return String(h || "").trim(); });
  var idIdx = headers.indexOf("id");
  var userIdx = headers.indexOf("username");
  var roleIdx = headers.indexOf("role");
  var statusIdx = headers.indexOf("status");
  var now = new Date().toISOString();

  var countActiveAdmins = function(excludeRow) {
    var cnt = 0;
    for (var r = 1; r < values.length; r++) {
      if (r === excludeRow) continue;
      if (String(values[r][roleIdx] || "").toLowerCase() === "admin" &&
          String(values[r][statusIdx] || "aktif").toLowerCase() === "aktif") {
        cnt++;
      }
    }
    return cnt;
  };

  if (action === "save_user") {
    var username = String(data.username || "").trim().toLowerCase();
    var password = String(data.password || "");
    if (!username || username.length < 3) {
      return { status: "error", retryable: false, message: "Username minimal 3 karakter." };
    }
    if (!/^[a-z0-9._-]+$/.test(username)) {
      return { status: "error", retryable: false, message: "Username hanya boleh huruf kecil, angka, titik, underscore, atau strip." };
    }
    if (password.length < 4) {
      return { status: "error", retryable: false, message: "Password minimal 4 karakter." };
    }
    for (var c = 1; c < values.length; c++) {
      if (String(values[c][userIdx] || "").trim().toLowerCase() === username) {
        return { status: "error", retryable: false, message: "Username '" + username + "' sudah terdaftar." };
      }
    }
    var newId = "usr_" + new Date().getTime();
    var rowMap = {
      id: newId,
      username: username,
      passwordHash: hashPassword(password),
      nama: sanitizeCellValue(String(data.nama || username).trim()),
      role: String(data.role || "user").toLowerCase() === "admin" ? "admin" : "user",
      jabatan: sanitizeCellValue(String(data.jabatan || "").trim()),
      unit: sanitizeCellValue(String(data.unit || "Direktorat Kesiapsiagaan").trim()),
      status: String(data.status || "aktif").toLowerCase() === "nonaktif" ? "nonaktif" : "aktif",
      updatedAt: now
    };
    var newRow = headers.map(function(h) { return rowMap.hasOwnProperty(h) ? rowMap[h] : ""; });
    values.push(newRow);
    sheet.getRange(1, 1, values.length, headers.length).setValues(values);
    SpreadsheetApp.flush();
    return { status: "success", message: "User baru berhasil ditambahkan.", user: sanitizeUserForClient(rowMap) };
  }

  var targetId = String(data.id || "").trim();
  var foundRow = -1;
  for (var r = 1; r < values.length; r++) {
    if (String(values[r][idIdx] || "").trim() === targetId) {
      foundRow = r;
      break;
    }
  }
  if (foundRow === -1) {
    return { status: "error", retryable: false, message: "Data user tidak ditemukan." };
  }

  if (action === "delete_user") {
    if (String(values[foundRow][idIdx]) === String(actorSession.id)) {
      return { status: "error", retryable: false, message: "Anda tidak dapat menghapus akun sendiri yang sedang login." };
    }
    if (String(values[foundRow][roleIdx]).toLowerCase() === "admin" && countActiveAdmins(foundRow) === 0) {
      return { status: "error", retryable: false, message: "Tidak dapat menghapus Administrator aktif terakhir." };
    }
    var oldRows = values.length;
    values.splice(foundRow, 1);
    sheet.getRange(1, 1, values.length, headers.length).setValues(values);
    if (oldRows > values.length) {
      sheet.getRange(values.length + 1, 1, oldRows - values.length, headers.length).clearContent();
    }
    SpreadsheetApp.flush();
    // Cabut seluruh token sesi aktif milik user yang dihapus
    revokeUserSessions(targetId);
    return { status: "success", message: "User berhasil dihapus dan sesi aktifnya dicabut." };
  }

  if (action === "reset_password") {
    var newPass = String(data.password || "");
    if (newPass.length < 4) {
      return { status: "error", retryable: false, message: "Password baru minimal 4 karakter." };
    }
    var pwdIdx = headers.indexOf("passwordHash");
    var updIdx = headers.indexOf("updatedAt");
    if (pwdIdx > -1) values[foundRow][pwdIdx] = hashPassword(newPass);
    if (updIdx > -1) values[foundRow][updIdx] = now;
    sheet.getRange(1, 1, values.length, headers.length).setValues(values);
    SpreadsheetApp.flush();
    // Cabut sesi lama setelah reset password (kecuali bila admin mereset akun sendiri? tetap aman dicabut jika bukan self)
    if (String(targetId) !== String(actorSession.id)) {
      revokeUserSessions(targetId);
    }
    return { status: "success", message: "Password user berhasil direset." };
  }

  if (action === "update_user") {
    var prevRole = String(values[foundRow][roleIdx] || "user").toLowerCase();
    var prevStatus = String(values[foundRow][statusIdx] || "aktif").toLowerCase();
    var nextRole = data.role !== undefined ? (String(data.role).toLowerCase() === "admin" ? "admin" : "user") : prevRole;
    var nextStatus = data.status !== undefined ? (String(data.status).toLowerCase() === "nonaktif" ? "nonaktif" : "aktif") : prevStatus;

    if ((nextRole !== "admin" || nextStatus !== "aktif") &&
        prevRole === "admin" &&
        countActiveAdmins(foundRow) === 0) {
      return { status: "error", retryable: false, message: "Minimal harus ada 1 Administrator aktif." };
    }
    if (data.password && String(data.password).length > 0 && String(data.password).length < 4) {
      return { status: "error", retryable: false, message: "Password baru minimal 4 karakter." };
    }

    var passwordChanged = Boolean(data.password && String(data.password).length >= 4);
    var updates = {
      nama: data.nama !== undefined ? sanitizeCellValue(String(data.nama).trim()) : undefined,
      role: nextRole,
      jabatan: data.jabatan !== undefined ? sanitizeCellValue(String(data.jabatan).trim()) : undefined,
      unit: data.unit !== undefined ? sanitizeCellValue(String(data.unit).trim()) : undefined,
      status: nextStatus,
      updatedAt: now
    };
    if (passwordChanged) {
      updates.passwordHash = hashPassword(String(data.password));
    }

    for (var hc = 0; hc < headers.length; hc++) {
      var col = headers[hc];
      if (updates.hasOwnProperty(col) && updates[col] !== undefined) {
        values[foundRow][hc] = updates[col];
      }
    }
    sheet.getRange(1, 1, values.length, headers.length).setValues(values);
    SpreadsheetApp.flush();

    // Cabut sesi aktif jika user dinonaktifkan, role berubah, atau password diubah
    var mustRevoke = (nextStatus !== "aktif") || (nextRole !== prevRole) || (passwordChanged && String(targetId) !== String(actorSession.id));
    if (mustRevoke) {
      revokeUserSessions(targetId);
    }

    var updatedObj = {};
    for (var ui = 0; ui < headers.length; ui++) updatedObj[headers[ui]] = values[foundRow][ui];
    return { status: "success", message: "Data user berhasil diperbarui.", user: sanitizeUserForClient(updatedObj) };
  }

  return { status: "error", retryable: false, message: "Aksi user tidak dikenali." };
}

function handleSheetAdminAction(ss, action, requestData) {
  var sheetName = String((requestData.data && requestData.data.sheetName) || requestData.sheetName || "").trim();
  if (!sheetName) {
    return { status: "error", retryable: false, message: "Nama sheet wajib diisi." };
  }

  if (action === "create_sheet") {
    if (sheetName.length > 100 || /[\[\]\*\?:\/\\]/.test(sheetName)) {
      return { status: "error", retryable: false, message: "Nama sheet tidak valid (maks. 100 karakter dan tanpa karakter [ ] * ? : / \\)." };
    }
    if (sheetName.toLowerCase() === USERS_SHEET_NAME.toLowerCase()) {
      return { status: "error", retryable: false, message: "Nama sheet 'Users' dicadangkan oleh sistem." };
    }
    if (findSheetCaseInsensitive(ss, sheetName)) {
      return { status: "error", retryable: false, message: "Sheet '" + sheetName + "' sudah ada." };
    }
    var sheetType = String((requestData.data && requestData.data.sheetType) || "pegawai").toLowerCase();
    var headers = sheetType === "rhk"
      ? ["id", "periode", "tahun", "nama", "nip", "jabatan", "rhkIntervensi", "rhkIndividu", "target", "realisasi"]
      : ["id", "periode", "tahun", "nama", "nip", "jabatan", "skp", "renAksi", "eviden", "upload"];
    var newSheet = ss.insertSheet(sheetName);
    newSheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    return { status: "success", message: "Sheet '" + sheetName + "' berhasil dibuat." };
  }

  if (action === "delete_sheet") {
    if (CORE_PROTECTED_SHEETS.indexOf(sheetName.toLowerCase()) > -1) {
      return { status: "error", retryable: false, message: "Sheet inti '" + sheetName + "' tidak boleh dihapus." };
    }
    var target = ss.getSheetByName(sheetName) || findSheetCaseInsensitive(ss, sheetName);
    if (!target) {
      return { status: "error", retryable: false, message: "Sheet '" + sheetName + "' tidak ditemukan." };
    }
    if (ss.getSheets().length <= 1) {
      return { status: "error", retryable: false, message: "Tidak dapat menghapus satu-satunya sheet." };
    }
    ss.deleteSheet(target);
    return { status: "success", message: "Sheet '" + sheetName + "' berhasil dihapus." };
  }

  return { status: "error", retryable: false, message: "Aksi sheet tidak dikenali." };
}

// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

function toLowerSet(arr) {
  var map = Object.create(null);
  for (var i = 0; i < arr.length; i++) {
    map[String(arr[i]).trim().toLowerCase()] = true;
  }
  return map;
}

function isRowEmpty(row) {
  for (var i = 0; i < row.length; i++) {
    if (row[i] !== "" && row[i] !== null && row[i] !== undefined) return false;
  }
  return true;
}

function isNonEmptyVal(val) {
  if (val === null || val === undefined) return false;
  if (typeof val === "number") return !isNaN(val);
  if (typeof val === "boolean") return true;
  return String(val).trim() !== "";
}

function findSheetCaseInsensitive(ss, name) {
  var exact = ss.getSheetByName(name);
  if (exact) return exact;
  var lower = String(name || "").trim().toLowerCase();
  var sheets = ss.getSheets();
  for (var i = 0; i < sheets.length; i++) {
    if (sheets[i].getName().trim().toLowerCase() === lower) return sheets[i];
  }
  return null;
}

function findSheetNameInList(sheets, possibleNames) {
  var set = toLowerSet(possibleNames);
  for (var i = 0; i < possibleNames.length; i++) {
    for (var j = 0; j < sheets.length; j++) {
      if (sheets[j].getName() === possibleNames[i]) return sheets[j].getName();
    }
  }
  for (var k = 0; k < sheets.length; k++) {
    if (set[sheets[k].getName().trim().toLowerCase()]) return sheets[k].getName();
  }
  return null;
}

function analyzeHeaders(headers) {
  var hSet = toLowerSet(headers || []);
  var hasCoreIdentity = Boolean(hSet["nama"] || hSet["nip"]);
  var hasPegawaiHeaders = Boolean(hSet["skp"] || hSet["renaksi"] || hSet["eviden"] || hSet["upload"]);
  var hasRhkHeaders = Boolean(hSet["rhkindividu"] || hSet["rhkintervensi"] || hSet["target"] || hSet["realisasi"]);
  return {
    hasCoreIdentity: hasCoreIdentity,
    hasPegawaiHeaders: hasPegawaiHeaders,
    hasRhkHeaders: hasRhkHeaders
  };
}

function detectCustomSheetType(sheet) {
  if (!sheet || sheet.getLastRow() < 1 || sheet.getLastColumn() < 1) return null;
  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0].map(function(h) {
    return String(h || "").trim();
  });
  var meta = analyzeHeaders(headers);
  if (!meta.hasCoreIdentity) return null;
  if (meta.hasPegawaiHeaders && meta.hasRhkHeaders) return "period";
  if (meta.hasRhkHeaders) return "rhk";
  if (meta.hasPegawaiHeaders) return "pegawai";
  return null;
}

function getFieldCaseInsensitive(obj, lowerKey) {
  if (!obj) return undefined;
  if (obj.hasOwnProperty(lowerKey)) return obj[lowerKey];
  for (var k in obj) {
    if (obj.hasOwnProperty(k) && String(k).trim().toLowerCase() === lowerKey) {
      return obj[k];
    }
  }
  return undefined;
}

function classifyRecordRow(item, headerMeta) {
  // 1. Jika sheet eksisting kebetulan punya kolom recordType, hormati nilainya
  var explicit = String(getFieldCaseInsensitive(item, "recordtype") || "").trim().toLowerCase();
  if (explicit === "rhk" || explicit === "pegawai") return explicit;

  // 2. Deteksi berdasarkan isi aktual baris (case-insensitive, tanpa mengubah struktur sheet)
  var hasRhkValues = (
    isNonEmptyVal(getFieldCaseInsensitive(item, "rhkindividu")) ||
    isNonEmptyVal(getFieldCaseInsensitive(item, "rhkintervensi")) ||
    isNonEmptyVal(getFieldCaseInsensitive(item, "target")) ||
    isNonEmptyVal(getFieldCaseInsensitive(item, "realisasi"))
  );
  var hasPegawaiValues = (
    typeof getFieldCaseInsensitive(item, "skp") === "boolean" ||
    typeof getFieldCaseInsensitive(item, "renaksi") === "boolean" ||
    typeof getFieldCaseInsensitive(item, "eviden") === "boolean" ||
    typeof getFieldCaseInsensitive(item, "upload") === "boolean"
  );

  if (hasRhkValues && !hasPegawaiValues) return "rhk";
  if (hasPegawaiValues && !hasRhkValues) return "pegawai";
  if (hasRhkValues) return "rhk";

  // 3. Fallback ke struktur header sheet
  if (headerMeta && headerMeta.hasRhkHeaders && !headerMeta.hasPegawaiHeaders) return "rhk";
  return "pegawai";
}

function rowArrayToObj(headers, row) {
  var obj = {};
  for (var j = 0; j < headers.length; j++) {
    var h = headers[j];
    if (!h) continue;
    var val = row[j];
    if (val === "true" || val === "TRUE" || val === true) obj[h] = true;
    else if (val === "false" || val === "FALSE" || val === false) obj[h] = false;
    else obj[h] = val;
  }
  return obj;
}

function sanitizeCellValue(val) {
  if (typeof val === "boolean" || typeof val === "number") return val;
  if (val === null || val === undefined) return "";
  var s = String(val);
  // Cegah formula injection untuk nilai string berbahaya (termasuk awalan '-')
  if (/^[=+\-@\t\r]/.test(s)) {
    return "'" + s;
  }
  return s;
}

function readRowsFromSheet(sheet, defaultPeriode, forcedType) {
  var lastRow = sheet ? sheet.getLastRow() : 0;
  var lastCol = sheet ? sheet.getLastColumn() : 0;

  if (!sheet || lastRow <= 1 || lastCol === 0) {
    var hasIdEmpty = false;
    var emptyMeta = analyzeHeaders([]);
    if (sheet && lastRow === 1 && lastCol > 0) {
      var firstHeaders = sheet.getRange(1, 1, 1, lastCol).getValues()[0].map(function(h) { return String(h || "").trim(); });
      hasIdEmpty = firstHeaders.indexOf("id") > -1;
      emptyMeta = analyzeHeaders(firstHeaders);
    }
    return { rows: [], hasIdCol: hasIdEmpty, headerMeta: emptyMeta };
  }

  // Selalu baca dari (1,1) agar _rowIndex selaras penuh dengan nomor baris di Google Sheet
  var values = sheet.getRange(1, 1, lastRow, lastCol).getValues();
  var headers = values[0].map(function(h) { return String(h || "").trim(); });
  var hasIdCol = headers.indexOf("id") > -1;
  var headerMeta = analyzeHeaders(headers);
  var sheetName = sheet.getName();
  var result = [];

  for (var i = 1; i < values.length; i++) {
    var row = values[i];
    if (isRowEmpty(row)) continue;

    var obj = {};
    for (var j = 0; j < headers.length; j++) {
      var rawHeader = headers[j];
      if (!rawHeader) continue;

      var val = row[j];
      if (val === "true" || val === "TRUE" || val === true) obj[rawHeader] = true;
      else if (val === "false" || val === "FALSE" || val === false) obj[rawHeader] = false;
      else if (val instanceof Date) obj[rawHeader] = val.toISOString();
      else obj[rawHeader] = val;
    }

    if (defaultPeriode && !obj.periode && !obj.Periode) obj.periode = defaultPeriode;
    if (obj.Periode && !obj.periode) obj.periode = obj.Periode;
    if (obj.Tahun && !obj.tahun) obj.tahun = String(obj.Tahun);
    else if (obj.tahun !== undefined && obj.tahun !== "") obj.tahun = String(obj.tahun);

    if (!obj.id) obj.id = sheetName + "_row_" + i;
    obj._sourceSheet = sheetName;
    obj._rowIndex = i + 1; // 1-based row index di Google Sheet
    if (forcedType) obj._recordType = forcedType;

    result.push(obj);
  }
  return { rows: result, hasIdCol: hasIdCol, headerMeta: headerMeta };
}
