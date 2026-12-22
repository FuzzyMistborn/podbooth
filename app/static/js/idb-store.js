// ── IndexedDB chunk persistence ──────────────────────────────────────────────
//
// Recording is local-only: every captured chunk is written here the moment
// it's produced, and nothing is sent to the server until the recording
// stops (see _uploadAllRecordedChunks in upload.js), which then reads every
// chunk back out and deletes it once the server ACKs the upload.
//
// recoverOrphanedChunks (upload.js) also reads this store on every join: it
// sweeps whatever's still left here — chunks from a run that never finished
// uploading because a crash/reload/closed tab happened before the post-stop
// upload pass completed — and resends them, making recordings resumable
// across a browser crash or full page reload.
//
// Every function here except idbPutChunk is best-effort and swallows its own
// errors, since a failed delete/read of already-durable data isn't fatal.
// idbPutChunk is the exception: with recording now local-only, its write IS
// the recording — there's no in-memory fallback copy once it's been called —
// so a failed write must propagate to the caller (see enqueueChunk in
// upload.js) rather than be silently swallowed, letting the recording
// continue while quietly missing data.

const IDB_DB_NAME = 'podbooth-recordings';
const IDB_DB_VERSION = 1;
const IDB_STORE = 'chunks';

let _idbPromise = null;

function _idbAvailable() {
  return typeof indexedDB !== 'undefined';
}

function _openIdb() {
  if (!_idbAvailable()) return Promise.resolve(null);
  if (_idbPromise) return _idbPromise;
  _idbPromise = new Promise((resolve) => {
    let req;
    try {
      req = indexedDB.open(IDB_DB_NAME, IDB_DB_VERSION);
    } catch (e) {
      console.warn('IndexedDB unavailable:', e);
      resolve(null);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => {
      console.warn('IndexedDB open failed:', req.error);
      resolve(null);
    };
    req.onblocked = () => {
      console.warn('IndexedDB open blocked (another tab holding an old version?)');
      resolve(null);
    };
  });
  return _idbPromise;
}

// Out-of-line composite key as a plain string, rather than an inline array
// keyPath — simpler to prefix-match for epoch cleanup (see idbDeleteEpoch).
function _chunkKey(sessionId, identity, epoch, trackType, chunkIndex) {
  return `${sessionId}::${identity}::${epoch}::${trackType}::${chunkIndex}`;
}

// Throws on any failure (DB unavailable, quota exceeded, transaction abort)
// rather than swallowing it — this write is the only copy of the chunk that
// will ever exist, so the caller needs to know it didn't happen.
async function idbPutChunk({ sessionId, identity, participant, epoch, trackType, chunkIndex, ext, meta, blob }) {
  const db = await _openIdb();
  if (!db) throw new Error('IndexedDB unavailable');
  const key = _chunkKey(sessionId, identity, epoch, trackType, chunkIndex);
  await new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readwrite');
    tx.objectStore(IDB_STORE).put({
      sessionId, identity, participant, epoch, trackType, chunkIndex, ext, meta, blob,
      size: blob.size, createdAt: Date.now(),
    }, key);
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function idbDeleteChunk(sessionId, identity, epoch, trackType, chunkIndex) {
  try {
    const db = await _openIdb();
    if (!db) return;
    const key = _chunkKey(sessionId, identity, epoch, trackType, chunkIndex);
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).delete(key);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } catch (e) {
    console.warn(`idbDeleteChunk failed for ${trackType}#${chunkIndex}:`, e);
  }
}

// Read one chunk record back out, blob included — used by the post-stop
// upload pass (see _uploadAllRecordedChunks in upload.js) to fetch a chunk
// immediately before sending it, rather than holding every recorded blob in
// memory at once.
async function idbGetChunk(sessionId, identity, epoch, trackType, chunkIndex) {
  try {
    const db = await _openIdb();
    if (!db) return null;
    const key = _chunkKey(sessionId, identity, epoch, trackType, chunkIndex);
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch (e) {
    console.warn(`idbGetChunk failed for ${trackType}#${chunkIndex}:`, e);
    return null;
  }
}

// Sweep every chunk belonging to one recording run (matches by key prefix,
// since chunks are keyed by a composite string rather than an inline range-
// queryable key). Called once a run finishes uploading successfully, as a
// backstop for any individual idbDeleteChunk call that failed along the way.
async function idbDeleteEpoch(sessionId, identity, epoch) {
  try {
    const db = await _openIdb();
    if (!db) return;
    const prefix = `${sessionId}::${identity}::${epoch}::`;
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      const store = tx.objectStore(IDB_STORE);
      const req = store.openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        if (typeof cursor.key === 'string' && cursor.key.startsWith(prefix)) {
          cursor.delete();
        }
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } catch (e) {
    console.warn(`idbDeleteEpoch failed for epoch=${epoch}:`, e);
  }
}

// Read metadata for every chunk currently sitting in IndexedDB, across all
// sessions/identities/epochs — blobs excluded so scanning the whole store
// (recoverOrphanedChunks in upload.js, run on every join) never has to hold
// more than one blob in memory at a time. Callers fetch the blob for a
// specific chunk via idbGetChunk right before sending it.
async function idbGetAllChunks() {
  try {
    const db = await _openIdb();
    if (!db) return [];
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).openCursor();
      const out = [];
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) { resolve(out); return; }
        const { sessionId, identity, participant, epoch, trackType, chunkIndex, ext, size, createdAt } = cursor.value;
        out.push({ sessionId, identity, participant, epoch, trackType, chunkIndex, ext, size, createdAt });
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    });
  } catch (e) {
    console.warn('idbGetAllChunks failed:', e);
    return [];
  }
}

// Free space below which a recording is at risk regardless of what share of
// the quota is used — a 12 Mbps video track writes ~90 MB a minute, so a
// huge quota that is 80% full can still leave less than an hour of room.
const IDB_MIN_FREE_BYTES = 1024 * 1024 * 1024;

// Best-effort pre-flight check so a browser that's already nearly out of
// storage quota surfaces a warning before recording starts, rather than
// failing silently mid-write later. Returns {usage, quota, free} when either
// over 90% of the quota is used or under IDB_MIN_FREE_BYTES is left.
async function idbCheckQuota() {
  try {
    if (!navigator.storage || !navigator.storage.estimate) return null;
    const { usage, quota } = await navigator.storage.estimate();
    if (quota && (usage / quota > 0.9 || quota - usage < IDB_MIN_FREE_BYTES)) {
      return { usage, quota, free: quota - usage };
    }
  } catch (e) {
    // ignore — quota estimation is advisory only
  }
  return null;
}

// Recording is local-only until stop, so IndexedDB holds the only copy of a
// take. Without persistent storage the browser may evict it under disk
// pressure (best-effort storage is evictable). Returns true when the origin's
// storage is persistent, false when the browser declined, null when the API
// is unavailable or threw.
async function idbRequestPersistence() {
  try {
    if (!navigator.storage || !navigator.storage.persist) return null;
    if (navigator.storage.persisted && await navigator.storage.persisted()) return true;
    return !!(await navigator.storage.persist());
  } catch (e) {
    return null;
  }
}
