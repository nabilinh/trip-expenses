// الحفظ في IndexedDB داخل الهاتف (بلا خادم). إن تعذّر IndexedDB نرجع إلى localStorage.

const DB_NAME = 'trip-expenses';
let dbp = null;

function openDb() {
  if (dbp) return dbp;
  dbp = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      db.createObjectStore('trips', { keyPath: 'id' });
      db.createObjectStore('meta', { keyPath: 'key' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

async function tx(store, mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const r = fn(t.objectStore(store));
    t.oncomplete = () => resolve(r && r.result);
    t.onerror = () => reject(t.error);
  });
}

// بديل localStorage
const LS = {
  trips: () => JSON.parse(localStorage.getItem('te.trips') || '[]'),
  saveTrips: (a) => localStorage.setItem('te.trips', JSON.stringify(a)),
};
let useLS = false;
let onChange = () => {};
// يُستدعى بعد كل حفظ أو حذف (للنسخ التلقائي إلى GitHub)
export const setOnChange = (fn) => { onChange = fn; };

export async function init() {
  try { await openDb(); } catch { useLS = true; }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
}

export async function allTrips() {
  if (useLS) return LS.trips();
  return tx('trips', 'readonly', (s) => s.getAll());
}

export async function saveTrip(trip) {
  trip.updatedAt = Date.now();
  if (useLS) {
    const a = LS.trips().filter((t) => t.id !== trip.id);
    a.push(trip);
    LS.saveTrips(a);
  } else {
    await tx('trips', 'readwrite', (s) => s.put(trip));
  }
  onChange();
}

export async function deleteTrip(id) {
  if (useLS) LS.saveTrips(LS.trips().filter((t) => t.id !== id));
  else await tx('trips', 'readwrite', (s) => s.delete(id));
  onChange();
}

export async function getMeta(key) {
  if (useLS) return JSON.parse(localStorage.getItem('te.' + key) || 'null');
  const r = await tx('meta', 'readonly', (s) => s.get(key));
  return r ? r.value : null;
}

export async function setMeta(key, value) {
  if (useLS) return localStorage.setItem('te.' + key, JSON.stringify(value));
  return tx('meta', 'readwrite', (s) => s.put({ key, value }));
}
