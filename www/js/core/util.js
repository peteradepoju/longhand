// Shared helpers: ids, time and size formatting, small async utilities.

export const APP_NAME = 'Longhand';

export function newId(prefix = 'rec') {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}${rand}`;
}

export const pad2 = (n) => String(Math.floor(n)).padStart(2, '0');

/** 3723000 -> "1:02:03"; under an hour -> "02:03" */
export function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h > 0 ? `${h}:${pad2(m)}:${pad2(sec)}` : `${pad2(m)}:${pad2(sec)}`;
}

/** "2h 05m", "12m", "45s" for summaries */
export function formatDurationWords(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${pad2(m)}m`;
  if (m > 0) return `${m}m`;
  return `${s}s`;
}

export function formatBytes(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 KB';
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** Wall-clock time of day, e.g. "10:42 AM" */
export function formatClock(ms, withSeconds = false) {
  return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', ...(withSeconds ? { second: '2-digit' } : {}) });
}

/** e.g. "Sun, Jan 3, 2027" */
export function formatDate(ms) {
  return new Date(ms).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

/** Safe file name stem from a title and a date: "Staff-meeting_2027-01-03" */
export function fileStem(title, ms) {
  const d = new Date(ms);
  const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const clean = (title || 'Recording').normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'Recording';
  return `${clean}_${date}`;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function concatBuffers(buffers) {
  let total = 0;
  for (const b of buffers) total += b.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const b of buffers) { out.set(new Uint8Array(b), off); off += b.byteLength; }
  return out.buffer;
}

/** Run async fn over items with limited concurrency, preserving order of results. */
export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; results[i] = await fn(items[i], i); }
  });
  await Promise.all(workers);
  return results;
}

/** Retry with exponential backoff. shouldRetry(err) decides; default retries everything. */
export async function withRetry(fn, { tries = 4, baseMs = 1500, shouldRetry = () => true, signal } = {}) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    try { return await fn(i); } catch (err) {
      lastErr = err;
      if (err?.name === 'AbortError' || i === tries - 1 || !shouldRetry(err)) throw err;
      await sleep(baseMs * 2 ** i + Math.random() * 400);
    }
  }
  throw lastErr;
}

/** Error with a message that is safe and useful to show to a non-technical user. */
export class UserError extends Error {
  constructor(message, { cause, code } = {}) { super(message); this.name = 'UserError'; this.cause = cause; this.code = code; }
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
