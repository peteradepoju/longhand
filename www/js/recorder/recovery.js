// Crash recovery: a recording whose page was closed, crashed or lost power leaves its last few seconds to
// minutes as loose chunks in the database. This turns them into ordinary (truncated) segments so the
// recording can be played, transcribed and exported like any other.
import {
  listRecordings, patchRecording, listChunkSegments, getChunks, deleteChunks, putSegment, getSegment, listSegmentMeta,
  kvGet, kvDelete,
} from '../core/db.js';
import { bus } from '../core/events.js';
import { concatBuffers, sleep } from '../core/util.js';
import { supports } from '../core/platform.js';
import { LOCK_NAME, recLockName } from './keep-alive.js';
import { liveKey } from './segment-writer.js';

// A live recording saves a heartbeat every 10 s. Older than this, nobody is writing to it any more.
const STALE_HEARTBEAT_MS = 60_000;
const CRASH_REASON = 'Longhand was closed or the device restarted while recording. Everything up to this point was saved.';

/**
 * skipId: the recording this tab is recording right now (never touched).
 * holdsLock: this tab holds the recorder lock, so no other tab can be recording.
 * Returns the recovered Recordings.
 */
export async function recoverCrashed({ skipId = null, holdsLock = false } = {}) {
  if (holdsLock) return recoverAll(skipId, false);
  if (!supports.webLocks()) return recoverAll(skipId, true);
  // The lock of a page that was just closed can take a moment to be released, so try a few times before
  // deciding that another tab is recording. In that case only clearly dead recordings are recovered.
  for (let attempt = 0; attempt < 4; attempt++) {
    const result = await navigator.locks.request(LOCK_NAME, { ifAvailable: true }, (lock) => (lock ? recoverAll(skipId, false) : null));
    if (result) return result;
    await sleep(300);
  }
  return recoverAll(skipId, true);
}

async function recoverAll(skipId, staleOnly) {
  const recovered = [];
  for (const rec of await listRecordings()) {
    if (rec.id === skipId) continue;
    try {
      const unfinished = rec.status !== 'done';
      if (staleOnly && (!unfinished || Date.now() - (rec.heartbeatAt || 0) < STALE_HEARTBEAT_MS)) continue;
      const idxs = await listChunkSegments(rec.id);
      // A finished recording normally has no loose chunks. If it does (a segment could not be stored when
      // it ended, for example the disk was full), saving them now still rescues that audio.
      if (!unfinished && !idxs.length) continue;
      const fixed = await whileNobodyWrites(rec.id, () => recoverOne(rec, idxs, unfinished));
      if (fixed) { recovered.push(fixed); bus.emit('recordings-changed', { id: fixed.id }); }
    } catch (err) {
      console.error('[recorder] could not recover recording', rec.id, err);
    }
  }
  return recovered;
}

/**
 * Run fn only when no page is writing this recording. The recorder holds a lock per recording for as long as
 * it writes, including while its page is frozen in the background and its heartbeat has gone stale. Taking the
 * chunks of such a recording would cut its current segment in two and lose the second half.
 * Resolves null when the recording is live somewhere else.
 */
function whileNobodyWrites(recId, fn) {
  if (!supports.webLocks()) return fn();
  return navigator.locks.request(recLockName(recId), { ifAvailable: true }, (lock) => (lock ? fn() : null));
}

async function recoverOne(rec, idxs, unfinished) {
  // Mark first: if recovery itself is cut short, the next app start picks it up again.
  if (unfinished) await patchRecording(rec.id, { status: 'interrupted' });

  const stored = await listSegmentMeta(rec.id);
  let prevEnd = stored.reduce((m, s) => Math.max(m, s.endWall || 0), rec.createdAt);
  let nextFree = stored.reduce((m, s) => Math.max(m, s.idx + 1), idxs.length ? idxs[idxs.length - 1] + 1 : 0);

  for (const idx of idxs) {
    const data = concatBuffers(await getChunks(rec.id, idx));
    const live = await kvGet(liveKey(rec.id, idx)).catch(() => undefined);
    if (!data.byteLength) { await deleteChunks(rec.id, idx); continue; }

    // A stored segment is never replaced by leftovers: they are at best the rest of that same file.
    if (stored.some((s) => s.idx === idx)) {
      const placed = await mergeLeftovers(rec, idx, data, live, nextFree);
      if (placed === nextFree) nextFree++;
      await kvDelete(liveKey(rec.id, idx)).catch(() => {});
      continue;
    }

    // The file has no duration in its header, so measure it by decoding. Fall back to what was last saved
    // while recording, then to an estimate from the size.
    const measured = await measureAudioMs(data);
    const audioMs = Math.round(measured ?? live?.audioMs ?? (data.byteLength * 8000) / (rec.bitrate || 12000));

    const startWall = live?.startWall ?? prevEnd;
    let timeline = Array.isArray(live?.timeline) ? live.timeline.filter((e) => e && e.t * 1000 <= audioMs) : [];
    if (!timeline.length || timeline[0].t !== 0) timeline = [{ t: 0, wall: startWall }, ...timeline];
    const last = timeline[timeline.length - 1];
    const endWall = Math.round(last.wall + (audioMs - last.t * 1000));

    await putSegment({
      recId: rec.id, idx, startWall, endWall, audioMs, bytes: data.byteLength,
      mime: live?.mime || rec.mime || 'audio/webm', timeline, truncated: true, data,
    });
    await kvDelete(liveKey(rec.id, idx)).catch(() => {});
    prevEnd = Math.max(prevEnd, endWall);
  }

  const metas = await listSegmentMeta(rec.id);
  const audioMs = metas.reduce((n, s) => n + (s.audioMs || 0), 0);
  const bytes = metas.reduce((n, s) => n + (s.bytes || 0), 0);
  const lastEnd = metas.reduce((m, s) => Math.max(m, s.endWall || 0), rec.createdAt);
  const totals = { audioMs, bytes, segmentCount: metas.length };
  if (!unfinished) return patchRecording(rec.id, totals);

  const endedAt = Math.max(rec.createdAt, rec.heartbeatAt || 0, lastEnd);
  const gaps = Array.isArray(rec.gaps) ? [...rec.gaps] : [];
  // If the recording was already interrupted when the app died, that open gap already tells the story.
  if (!gaps.length || gaps[gaps.length - 1].resumedAt !== null) gaps.push({ at: endedAt, reason: CRASH_REASON, resumedAt: null });
  return patchRecording(rec.id, {
    ...totals, status: 'done', endedAt, gaps,
    elapsedMs: Math.max(rec.elapsedMs || 0, endedAt - rec.createdAt),
  });
}

/**
 * Chunks left over for a segment number that already has a stored file. Three cases:
 *  - they continue the stored file (same recorder run, written after the first part was stored): joined to it
 *    they make the whole segment, so the stored file is extended;
 *  - they are a file of their own: stored under a new number (returned), nothing is overwritten;
 *  - they cannot be played either way: removed, they are of no use to anyone.
 * When this browser cannot decode audio at all nothing can be judged, so everything is left as it is.
 */
async function mergeLeftovers(rec, idx, data, live, freeIdx) {
  if (!canDecode()) return null;
  const existing = await getSegment(rec.id, idx);
  if (!existing) return null;
  const ownMs = await measureAudioMs(data);
  if (ownMs) {
    const startWall = Math.max(existing.endWall || 0, live?.startWall || 0);
    await putSegment({
      recId: rec.id, idx: freeIdx, startWall, endWall: Math.round(startWall + ownMs), audioMs: Math.round(ownMs),
      bytes: data.byteLength, mime: existing.mime, timeline: [{ t: 0, wall: startWall }], truncated: true, data,
    });
    await deleteChunks(rec.id, idx);
    return freeIdx;
  }
  const joined = concatBuffers([existing.data, data]);
  const joinedMs = await measureAudioMs(joined);
  if (joinedMs && joinedMs > (existing.audioMs || 0)) {
    const audioMs = Math.round(joinedMs);
    let timeline = Array.isArray(live?.timeline) && live.timeline[0]?.wall === existing.startWall ? live.timeline : existing.timeline;
    timeline = (timeline || []).filter((e) => e && e.t * 1000 <= audioMs);
    if (!timeline.length) timeline = [{ t: 0, wall: existing.startWall }];
    const last = timeline[timeline.length - 1];
    // putSegment stores the longer file and removes the chunks in one transaction.
    await putSegment({
      ...existing, audioMs, bytes: joined.byteLength, timeline, truncated: true, data: joined,
      endWall: Math.max(existing.endWall || 0, Math.round(last.wall + (audioMs - last.t * 1000))),
    });
    return idx;
  }
  await deleteChunks(rec.id, idx);
  return null;
}

const canDecode = () => !!(window.OfflineAudioContext || window.webkitOfflineAudioContext);

/** Duration of an audio file in ms by decoding it, or null when it cannot be decoded here. */
async function measureAudioMs(data) {
  const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!Offline) return null;
  try {
    // 16 kHz mono keeps the decoded copy small (about 4 MB per minute of audio), one segment at a time.
    const buf = await new Offline(1, 1, 16000).decodeAudioData(data.slice(0));
    return Number.isFinite(buf.duration) && buf.duration > 0 ? buf.duration * 1000 : null;
  } catch {
    return null;
  }
}
