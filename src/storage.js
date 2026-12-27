const DB_NAME = "wortnetz_db";
const DB_VERSION = 1;
const STORE_NAME = "kv";
const STATE_KEY = "kap_01_state";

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

export function exportBackupJSON(state) {
  return JSON.stringify(
    {
      app: "WortNetz",
      version: 1,
      exportedAt: new Date().toISOString(),
      state
    },
    null,
    2
  );
}

export function importBackupJSON(jsonText) {
  const parsed = JSON.parse(jsonText);
  if (!parsed || typeof parsed !== "object" || !parsed.state || !parsed.state.progress) {
    throw new Error("Неверный формат резервной копии WortNetz.");
  }
  return parsed.state;
}
