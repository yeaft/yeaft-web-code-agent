// An optional bounded read-through cache. Never reopen the retired full transcript DB.
const DB = 'yeaft-session-tails';
const STORE = 'tails';
const LIMIT = 16;
export const TAIL_TTL = 24 * 60 * 60 * 1000;
let opening;

function open() {
  if (!opening) {
    opening = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB, 1);
      request.onupgradeneeded = () => {
        const table = request.result.createObjectStore(STORE);
        table.createIndex('time', 'savedAt');
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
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

export function putTail(key, record) {
  return run('readwrite', table => {
    table.put(record, key);
    // Visit only keys, never deserialize other Sessions to enforce retention.
    let count = 0;
    const cursor = table.index('time').openKeyCursor(null, 'prev');
    cursor.onsuccess = () => {
      const row = cursor.result;
      if (!row) return;
      if (++count > LIMIT || row.key < Date.now() - TAIL_TTL) table.delete(row.primaryKey);
      row.continue();
    };
  });
}
