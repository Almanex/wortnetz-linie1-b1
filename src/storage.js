const DB_NAME = "wortnetz_db";
const DB_VERSION = 1;
const STORE_NAME = "kv";
const STATE_KEY = "kap_01_state";

export function chapterStateKey(chapterId = "kap_01") {
  return `${chapterId}_state`;
}

let memoryFallback = null;

function openIndexedDb() {
  return new Promise((resolve, reject) => {
    try {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB unavailable"));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("IndexedDB open error"));
      req.onblocked = () => reject(new Error("IndexedDB blocked"));
    } catch (err) {
      reject(err);
    }
  });
}

export async function loadState(key = STATE_KEY) {
  try {
    const db = await openIndexedDb();
    const val = await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
    db.close();
    if (val) return val;
  } catch {
    // Fallback to localStorage below
  }

  try {
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(`wortnetz:${key}`);
      if (raw) return JSON.parse(raw);
    }
  } catch {
    // Fallback to memory below
  }

  return memoryFallback ? JSON.parse(JSON.stringify(memoryFallback)) : null;
}

export async function saveState(state, key = STATE_KEY) {
  memoryFallback = JSON.parse(JSON.stringify(state));

  try {
    const db = await openIndexedDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).put(state, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Continue to localStorage fallback
  }

  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(`wortnetz:${key}`, JSON.stringify(state));
    }
  } catch {
    // In-memory state already stored
  }
}

export async function resetProgress(key = STATE_KEY) {
  memoryFallback = null;
  try {
    const db = await openIndexedDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      tx.objectStore(STORE_NAME).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  } catch {
    // Ignore
  }
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(`wortnetz:${key}`);
    }
  } catch {
    // Ignore
  }
}

export function exportBackupJSON(state, chapterId = "kap_01") {
  return JSON.stringify(
    {
      app: "WortNetz",
      version: 1,
      chapterId,
      exportedAt: new Date().toISOString(),
      state
    },
    null,
    2
  );
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

function clampNum(val, min, max, fallback) {
  return Number.isFinite(val) ? Math.max(min, Math.min(max, Math.round(val))) : fallback;
}

function sanitizeProgressAndMeta(rawState, validNodeIds = null, allowEmpty = false) {
  if (!rawState || !isPlainObject(rawState.progress)) {
    throw new Error("Неверный формат резервной копии WortNetz: отсутствует прогресс.");
  }

  const validSet = validNodeIds ? new Set(validNodeIds) : null;
  const forbidden = new Set(["__proto__", "constructor", "prototype"]);
  const rawEntries = Object.entries(rawState.progress);
  const progress = {};
  let importedCount = 0;

  for (const [key, entry] of rawEntries) {
    if (forbidden.has(key)) continue;
    if (validSet && !validSet.has(key)) continue;
    if (!isPlainObject(entry)) continue;

    progress[key] = {
      nodeId: key,
      unlocked: Boolean(entry.unlocked),
      strength: clampNum(entry.strength, 0, 100, 0),
      lastSeenAt: Number.isFinite(entry.lastSeenAt) && entry.lastSeenAt >= 0 ? Math.round(entry.lastSeenAt) : 0,
      seenCount: Number.isFinite(entry.seenCount) && entry.seenCount >= 0 ? Math.round(entry.seenCount) : 0,
      avgResponseMs: clampNum(entry.avgResponseMs, 0, 60000, 0),
      mistakes: Number.isFinite(entry.mistakes) && entry.mistakes >= 0 ? Math.round(entry.mistakes) : 0
    };
    importedCount += 1;
  }

  if (!allowEmpty && rawEntries.length > 0 && importedCount === 0) {
    throw new Error("В файле не найдено подходящих слов для текущей главы.");
  }

  const meta = {};
  if (isPlainObject(rawState.meta)) {
    const m = rawState.meta;
    if (Number.isFinite(m.bestCombo)) meta.bestCombo = clampNum(m.bestCombo, 1, 999, 1);
    if (Number.isFinite(m.sprintsDone) && m.sprintsDone >= 0) meta.sprintsDone = Math.round(m.sprintsDone);
    if (Number.isFinite(m.blitzBest)) meta.blitzBest = clampNum(m.blitzBest, 0, 999, 0);
    if (typeof m.bossDone === "boolean") meta.bossDone = m.bossDone;
    if (["S", "A", "B", null].includes(m.bossBestRank)) meta.bossBestRank = m.bossBestRank;
    if (typeof m.muted === "boolean") meta.muted = m.muted;
    if (["auto", "light", "dark"].includes(m.theme)) meta.theme = m.theme;
  }

  return { progress, meta, importedCount };
}

function sanitizePrefs(rawPrefs) {
  const prefs = {};
  if (!isPlainObject(rawPrefs)) return prefs;
  if (typeof rawPrefs.activeChapterId === "string" && /^[a-z0-9_-]{1,32}$/i.test(rawPrefs.activeChapterId)) {
    prefs.activeChapterId = rawPrefs.activeChapterId;
  }
  if (typeof rawPrefs.muted === "boolean") prefs.muted = rawPrefs.muted;
  if (["auto", "light", "dark"].includes(rawPrefs.theme)) prefs.theme = rawPrefs.theme;
  if (typeof rawPrefs.autoAdvance === "boolean") prefs.autoAdvance = rawPrefs.autoAdvance;
  if (typeof rawPrefs.autoSpeak === "boolean") prefs.autoSpeak = rawPrefs.autoSpeak;
  if (typeof rawPrefs.blindHoren === "boolean") prefs.blindHoren = rawPrefs.blindHoren;
  if (typeof rawPrefs.typingMode === "boolean") prefs.typingMode = rawPrefs.typingMode;
  if (typeof rawPrefs.voiceURI === "string") prefs.voiceURI = rawPrefs.voiceURI.slice(0, 200);
  if (Number.isFinite(rawPrefs.globalBlitzBest)) prefs.globalBlitzBest = clampNum(rawPrefs.globalBlitzBest, 0, 999, 0);
  if (Number.isFinite(rawPrefs.examBestPct)) prefs.examBestPct = clampNum(rawPrefs.examBestPct, 0, 100, 0);
  if (isPlainObject(rawPrefs.dailySpark)) {
    const ds = rawPrefs.dailySpark;
    const dateStr = typeof ds.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(ds.date) ? ds.date : "";
    prefs.dailySpark = {
      date: dateStr,
      wordsLit: clampNum(ds.wordsLit, 0, 9999, 0),
      runsDone: clampNum(ds.runsDone, 0, 999, 0),
      activeDays: clampNum(ds.activeDays, 0, 99999, 0)
    };
  }
  return prefs;
}

export function exportAllChaptersBackupJSON(chaptersStateMap, prefs = {}) {
  return JSON.stringify(
    {
      app: "WortNetz",
      version: 2,
      scope: "all",
      exportedAt: new Date().toISOString(),
      prefs,
      chapters: chaptersStateMap
    },
    null,
    2
  );
}

export function importBackupJSON(jsonText, options = {}) {
  if (typeof jsonText !== "string") {
    throw new Error("Файл повреждён или не является корректным JSON.");
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error("Файл повреждён или не является корректным JSON.");
  }

  if (!isPlainObject(parsed)) {
    throw new Error("Неверный формат резервной копии WortNetz.");
  }

  if ("app" in parsed && parsed.app !== "WortNetz") {
    throw new Error("Этот файл не является резервной копией WortNetz.");
  }

  const { validNodeIds = null, expectedChapterId = null } = options;
  if (expectedChapterId && parsed.chapterId && parsed.chapterId !== expectedChapterId) {
    throw new Error("Резервная копия относится к другой главе.");
  }

  let rawState = null;
  if (isPlainObject(parsed.state)) {
    rawState = parsed.state;
  } else if (isPlainObject(parsed.progress)) {
    rawState = parsed;
  }

  return sanitizeProgressAndMeta(rawState, validNodeIds, false);
}

export function importAnyBackupJSON(jsonText, options = {}) {
  if (typeof jsonText !== "string") {
    throw new Error("Файл повреждён или не является корректным JSON.");
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error("Файл повреждён или не является корректным JSON.");
  }

  if (!isPlainObject(parsed)) {
    throw new Error("Неверный формат резервной копии WortNetz.");
  }

  if ("app" in parsed && parsed.app !== "WortNetz") {
    throw new Error("Этот файл не является резервной копией WortNetz.");
  }

  const { packsById = {}, expectedChapterId = null } = options;

  if (isPlainObject(parsed.chapters)) {
    const forbidden = new Set(["__proto__", "constructor", "prototype"]);
    const chapters = {};
    let importedWords = 0;

    for (const [chId, rawChState] of Object.entries(parsed.chapters)) {
      if (forbidden.has(chId)) continue;
      const pack = packsById[chId];
      if (!pack || !isPlainObject(rawChState)) continue;
      const validIds = pack.nodes.map((n) => n.id);
      const cleaned = sanitizeProgressAndMeta(rawChState, validIds, true);
      chapters[chId] = { progress: cleaned.progress, meta: cleaned.meta };
      importedWords += cleaned.importedCount;
    }

    const chapterCount = Object.keys(chapters).length;
    if (chapterCount === 0) {
      throw new Error("В файле не найдено подходящих глав для текущего приложения.");
    }

    return {
      scope: "all",
      chapters,
      prefs: sanitizePrefs(parsed.prefs),
      chapterCount,
      importedWords
    };
  }

  const targetChapterId = typeof parsed.chapterId === "string" ? parsed.chapterId : expectedChapterId;
  if (targetChapterId && packsById[targetChapterId]) {
    const validIds = packsById[targetChapterId].nodes.map((n) => n.id);
    const res = importBackupJSON(jsonText, {
      validNodeIds: validIds,
      expectedChapterId: targetChapterId
    });
    return { scope: "chapter", chapterId: targetChapterId, ...res };
  }

  const fallbackValidIds =
    expectedChapterId && packsById[expectedChapterId]
      ? packsById[expectedChapterId].nodes.map((n) => n.id)
      : null;
  const res = importBackupJSON(jsonText, {
    validNodeIds: fallbackValidIds,
    expectedChapterId
  });
  return { scope: "chapter", chapterId: expectedChapterId, ...res };
}

function bytesToBase64Url(bytes) {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(b64url) {
  let b64 = String(b64url || "").replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4 !== 0) b64 += "=";
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export async function encodeBackupCode(jsonText) {
  const rawBytes = new TextEncoder().encode(String(jsonText || ""));
  if (typeof CompressionStream !== "undefined") {
    try {
      const cs = new CompressionStream("gzip");
      const writer = cs.writable.getWriter();
      writer.write(rawBytes);
      writer.close();
      const buf = await new Response(cs.readable).arrayBuffer();
      return `WN2:${bytesToBase64Url(new Uint8Array(buf))}`;
    } catch {
      /* Fallback to uncompressed base64 */
    }
  }
  return `WN1:${bytesToBase64Url(rawBytes)}`;
}

export async function decodeBackupCode(codeText) {
  const trimmed = String(codeText || "").trim();
  if (!trimmed) throw new Error("Вставьте код резервной копии WortNetz.");
  if (trimmed.startsWith("{")) return trimmed;
  if (trimmed.startsWith("WN2:")) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("Браузер не поддерживает распаковку сжатого кода. Используйте файл JSON.");
    }
    try {
      const bytes = base64UrlToBytes(trimmed.slice(4));
      const ds = new DecompressionStream("gzip");
      const writer = ds.writable.getWriter();
      writer.write(bytes);
      writer.close();
      const buf = await new Response(ds.readable).arrayBuffer();
      return new TextDecoder().decode(buf);
    } catch {
      throw new Error("Код резервной копии повреждён или обрезан.");
    }
  }
  if (trimmed.startsWith("WN1:")) {
    try {
      const bytes = base64UrlToBytes(trimmed.slice(4));
      return new TextDecoder().decode(bytes);
    } catch {
      throw new Error("Код резервной копии повреждён или обрезан.");
    }
  }
  throw new Error("Неизвестный формат кода WortNetz (ожидается WN2:... или JSON).");
}

