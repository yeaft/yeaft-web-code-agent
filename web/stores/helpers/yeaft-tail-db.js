// An optional bounded read-through cache. Never reopen the retired full transcript DB.
const DB = 'yeaft-session-tails';
const STORE = 'tails';
export const TAIL_IDLE_MS = 14 * 24 * 60 * 60 * 1000;
let opening;

// Open in parallel with Agent discovery. No conversation is read until its
// owner, Agent and Session have been checked by the bootstrap path.
export function warmTailDatabase() {
  try { if (globalThis.indexedDB) void open(); } catch { /* storage disabled */ }
}

function open() {
  if (!opening) {
    opening = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB, 2);
      // Some private browsers or a blocked upgrade may never finish opening.
      // Don't let optional writes or the logout cleanup wait indefinitely.
      let abandoned = false;
      const timer = setTimeout(() => { abandoned = true; resolve(null); }, 1500);
      request.onupgradeneeded = () => {
        const table = request.result.objectStoreNames.contains(STORE)
          ? request.transaction.objectStore(STORE) : request.result.createObjectStore(STORE);
        table.createIndex('access', 'lastAccessed');
        if (table.indexNames.contains('time')) {
          table.deleteIndex('time');
          const cursor = table.openCursor();
          cursor.onsuccess = () => {
            const row = cursor.result;
            if (!row) return;
            row.update({ ...row.value, lastAccessed: row.value.savedAt });
            row.continue();
          };
        }
      };
      request.onerror = () => { clearTimeout(timer); reject(request.error); };
      request.onsuccess = () => {
        clearTimeout(timer);
        const db = request.result;
        if (abandoned) { db.close(); return; }
        db.onversionchange = db.onclose = () => { db.close(); opening = null; };
        resolve(db);
      };
    }).catch(() => { opening = null; return null; });
  }
  return opening;
}

async function run(mode, operation) {
  try {
    const db = await open();
    if (!db) return null;
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      tx.onabort = () => reject(tx.error);
      const request = operation(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(request?.result ?? null);
    });
  } catch { return null; } // denied, quota, private browsing or closing tab
}

export function readTail(key) {
  return run('readonly', table => table.get(key));
}

export function deleteTail(owner, agentId, sessionId) {
  if (!owner) return;
  return run('readwrite', table => table.delete(agentId && sessionId ? [owner, agentId, sessionId]
    : IDBKeyRange.bound([owner], [owner, []])));
}

// A snapshot is one contiguous history page. Every restore loads all its turns;
// evicting individual rows would leave holes behind the incremental cursor.
export function touchTail(key, now = Date.now()) {
  return run('readwrite', table => {
    const request = table.get(key);
    request.onsuccess = () => {
      const current = request.result;
      if (current && current.lastAccessed < now) table.put({ ...current, lastAccessed: now }, key);
    };
  });
}

export function putTail(key, record) {
  return run('readwrite', table => {
    const now = Date.now();
    const cutoff = now - TAIL_IDLE_MS;
    const request = table.get(key);
    request.onsuccess = () => {
      // A late background sync must not undo a visit from a newer tab.
      const lastAccessed = Math.max(request.result?.lastAccessed || 0, record.lastAccessed);
      if (lastAccessed > cutoff) table.put({ ...record, lastAccessed }, key);
      // Only scan expired keys, not every stored conversation.
      const cursor = table.index('access').openKeyCursor(IDBKeyRange.upperBound(cutoff));
      cursor.onsuccess = () => {
        const row = cursor.result;
        if (!row) return;
        table.delete(row.primaryKey);
        row.continue();
      };
    };
  });
}
