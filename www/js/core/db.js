// IndexedDB storage. Audio is stored as ArrayBuffers (never Blobs: Safari's IndexedDB Blob support is unreliable).
//
// Stores
//   recordings   key id                      -> Recording (metadata only)
//   chunks       key [recId, segIdx, seq]    -> {recId, segIdx, seq, data:ArrayBuffer}   live audio, written every second or two
//   segments     key [recId, idx]            -> Segment (one standalone audio file, a few minutes long)
//   transcripts  key [recId, segIdx]         -> TranscriptPart
//   notes        key recId                   -> {recId, data, at}
//   kv           key k                       -> {k, v}
//
// See CONTRACT.md for the record shapes.

const DB_NAME = 'longhand';
const DB_VERSION = 1;
let dbPromise = null;

export function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('recordings')) db.createObjectStore('recordings', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('chunks')) db.createObjectStore('chunks', { keyPath: ['recId', 'segIdx', 'seq'] });
      if (!db.objectStoreNames.contains('segments')) db.createObjectStore('segments', { keyPath: ['recId', 'idx'] });
      if (!db.objectStoreNames.contains('transcripts')) db.createObjectStore('transcripts', { keyPath: ['recId', 'segIdx'] });
      if (!db.objectStoreNames.contains('notes')) db.createObjectStore('notes', { keyPath: 'recId' });
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv', { keyPath: 'k' });
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => console.warn('[db] open blocked by another tab');
  });
  return dbPromise;
}

const reqP = (req) => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
const txDone = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = () => reject(tx.error);
  tx.onabort = () => reject(tx.error || new DOMException('Transaction aborted', 'AbortError'));
});

async function tx(stores, mode, opts) {
  const db = await openDb();
  return db.transaction(stores, mode, opts);
}

const recRange = (recId) => IDBKeyRange.bound([recId], [recId, []]);
const segRange = (recId, segIdx) => IDBKeyRange.bound([recId, segIdx], [recId, segIdx, []]);

// ---------- recordings ----------

export async function putRecording(rec) {
  const t = await tx('recordings', 'readwrite', { durability: 'strict' });
  t.objectStore('recordings').put(rec);
  await txDone(t);
  return rec;
}

export async function getRecording(id) {
  const t = await tx('recordings', 'readonly');
  return (await reqP(t.objectStore('recordings').get(id))) || null;
}

/** Newest first. */
export async function listRecordings() {
  const t = await tx('recordings', 'readonly');
  const all = await reqP(t.objectStore('recordings').getAll());
  return all.sort((a, b) => b.createdAt - a.createdAt);
}

/** Read-modify-write in one transaction. patch is an object or a function (rec) => changes. Returns the updated record, or null if missing. */
export async function patchRecording(id, patch) {
  const t = await tx('recordings', 'readwrite');
  const store = t.objectStore('recordings');
  const cur = await reqP(store.get(id));
  if (!cur) { await txDone(t).catch(() => {}); return null; }
  const changes = typeof patch === 'function' ? patch(cur) : patch;
  const next = { ...cur, ...changes };
  store.put(next);
  await txDone(t);
  return next;
}

/** Deletes the recording and everything attached to it. */
export async function deleteRecording(id) {
  const t = await tx(['recordings', 'chunks', 'segments', 'transcripts', 'notes'], 'readwrite');
  t.objectStore('recordings').delete(id);
  t.objectStore('chunks').delete(recRange(id));
  t.objectStore('segments').delete(recRange(id));
  t.objectStore('transcripts').delete(recRange(id));
  t.objectStore('notes').delete(id);
  await txDone(t);
}

// ---------- live chunks ----------

export async function appendChunk(recId, segIdx, seq, data) {
  const t = await tx('chunks', 'readwrite');
  t.objectStore('chunks').put({ recId, segIdx, seq, data });
  await txDone(t);
}

/** Chunks of one segment in order, as ArrayBuffers. */
export async function getChunks(recId, segIdx) {
  const t = await tx('chunks', 'readonly');
  const rows = await reqP(t.objectStore('chunks').getAll(segRange(recId, segIdx)));
  return rows.sort((a, b) => a.seq - b.seq).map((r) => r.data);
}

export async function deleteChunks(recId, segIdx) {
  const t = await tx('chunks', 'readwrite');
  t.objectStore('chunks').delete(segRange(recId, segIdx));
  await txDone(t);
}

/** Segment indexes that still have un-consolidated chunks (left behind by a crash). */
export async function listChunkSegments(recId) {
  const t = await tx('chunks', 'readonly');
  const keys = await reqP(t.objectStore('chunks').getAllKeys(recRange(recId)));
  return [...new Set(keys.map((k) => k[1]))].sort((a, b) => a - b);
}

// ---------- segments ----------

/** Atomically stores a finished segment and removes its live chunks. */
export async function putSegment(seg) {
  const t = await tx(['segments', 'chunks'], 'readwrite', { durability: 'strict' });
  t.objectStore('segments').put(seg);
  t.objectStore('chunks').delete(segRange(seg.recId, seg.idx));
  await txDone(t);
}

export async function getSegment(recId, idx) {
  const t = await tx('segments', 'readonly');
  return (await reqP(t.objectStore('segments').get([recId, idx]))) || null;
}

/** Segment records without their audio data, in order. Reads one at a time to keep memory flat. */
export async function listSegmentMeta(recId) {
  const t = await tx('segments', 'readonly');
  const out = [];
  await new Promise((resolve, reject) => {
    const cur = t.objectStore('segments').openCursor(recRange(recId));
    cur.onsuccess = () => {
      const c = cur.result;
      if (!c) return resolve();
      const { data, ...meta } = c.value;
      out.push(meta);
      c.continue();
    };
    cur.onerror = () => reject(cur.error);
  });
  return out.sort((a, b) => a.idx - b.idx);
}

// ---------- transcripts ----------

export async function putTranscriptPart(part) {
  const t = await tx('transcripts', 'readwrite');
  t.objectStore('transcripts').put(part);
  await txDone(t);
}

export async function listTranscriptParts(recId) {
  const t = await tx('transcripts', 'readonly');
  const rows = await reqP(t.objectStore('transcripts').getAll(recRange(recId)));
  return rows.sort((a, b) => a.segIdx - b.segIdx);
}

export async function clearTranscript(recId) {
  const t = await tx('transcripts', 'readwrite');
  t.objectStore('transcripts').delete(recRange(recId));
  await txDone(t);
}

// ---------- notes ----------

export async function putNotes(recId, data) {
  const t = await tx('notes', 'readwrite');
  t.objectStore('notes').put({ recId, data, at: Date.now() });
  await txDone(t);
}

export async function getNotes(recId) {
  const t = await tx('notes', 'readonly');
  const row = await reqP(t.objectStore('notes').get(recId));
  return row ? row.data : null;
}

export async function clearNotes(recId) {
  const t = await tx('notes', 'readwrite');
  t.objectStore('notes').delete(recId);
  await txDone(t);
}

// ---------- key/value ----------

export async function kvGet(k) {
  const t = await tx('kv', 'readonly');
  const row = await reqP(t.objectStore('kv').get(k));
  return row ? row.v : undefined;
}

export async function kvSet(k, v) {
  const t = await tx('kv', 'readwrite');
  t.objectStore('kv').put({ k, v });
  await txDone(t);
}

export async function kvDelete(k) {
  const t = await tx('kv', 'readwrite');
  t.objectStore('kv').delete(k);
  await txDone(t);
}

// ---------- storage health ----------

/** {usage, quota, persisted} in bytes; nulls when the browser does not say. */
export async function storageInfo() {
  let usage = null, quota = null, persisted = null;
  try { const e = await navigator.storage?.estimate?.(); if (e) { usage = e.usage ?? null; quota = e.quota ?? null; } } catch {}
  try { persisted = (await navigator.storage?.persisted?.()) ?? null; } catch {}
  return { usage, quota, persisted };
}

/** Ask the browser not to evict our data. Safe to call repeatedly. */
export async function requestPersist() {
  try { return (await navigator.storage?.persist?.()) ?? false; } catch { return false; }
}
