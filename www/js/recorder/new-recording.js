// Builds the Recording record for a new web recording (shape in CONTRACT.md, "Record shapes").
import { newId, formatClock } from '../core/util.js';
import { pickRecordingMime } from '../core/platform.js';
import { getSetting } from '../core/settings.js';

const KIND_LABEL = { meeting: 'Meeting', sermon: 'Sermon', other: 'Recording' };

export function newRecording({ title = '', kind = 'other', mode = 'session' } = {}) {
  if (!KIND_LABEL[kind]) kind = 'other';
  if (mode !== 'allday') mode = 'session';
  const skipSetting = getSetting('skipSilence');
  const now = Date.now();
  return {
    id: newId('rec'),
    // A recording always has a name people can recognise in the library, even when they typed none.
    title: String(title || '').trim() || `${KIND_LABEL[kind]}, ${formatClock(now)}`,
    kind, mode, createdAt: now, endedAt: null, status: 'recording',
    elapsedMs: 0, audioMs: 0, bytes: 0,
    mime: pickRecordingMime(),
    bitrate: Math.min(128000, Math.max(6000, Number(getSetting('bitrate')) || 12000)),
    skipSilence: skipSetting === 'always' || (skipSetting === 'allday' && mode === 'allday'),
    segmentCount: 0, gaps: [], heartbeatAt: now, source: 'web',
    transcript: { status: 'none', engine: null, provider: null, model: null, segmentsDone: 0, updatedAt: now, error: null },
    notes: { status: 'none', backend: null, model: null, updatedAt: now, error: null },
  };
}
