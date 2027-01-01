// Wording helpers shared by the views: titles, costs, waiting times, storage.
import { formatClock, formatBytes } from '../core/util.js';

export const KINDS = [
  { value: 'meeting', label: 'Meeting' },
  { value: 'sermon', label: 'Sermon' },
  { value: 'other', label: 'Other' },
];
export const kindLabel = (kind) => KINDS.find((k) => k.value === kind)?.label || 'Other';

// Some browsers put a narrow no-break space before AM/PM. It is fine on screen but awkward in titles and
// file names, so clock text made here always uses an ordinary space.
export const clock = (ms, withSeconds = false) => formatClock(ms, withSeconds).replace(/[\u202f\u00a0]/g, ' ');

/** "Meeting, Jan 3, 10:30 AM": the name a recording gets when the person did not type one. */
export function defaultTitle(kind, ms = Date.now()) {
  const word = kind === 'other' ? 'Recording' : kindLabel(kind);
  const date = new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });
  return `${word}, ${date}, ${clock(ms)}`;
}

/** "Sun, Jan 3" for this year, with the year added for older recordings. */
export function shortDate(ms) {
  const d = new Date(ms);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
}

/** Cost of a cloud job in words. null means the price is not known for that service. */
export function costWords(usd) {
  if (usd === null || usd === undefined) return 'The cost depends on your plan with this service.';
  if (usd < 0.01) return 'Less than 1 cent for this recording.';
  if (usd < 1) { const c = Math.round(usd * 100); return `About ${c} ${c === 1 ? 'cent' : 'cents'} for this recording.`; }
  return `About $${usd.toFixed(2)} for this recording.`;
}

/** A rough wait in words: "under a minute", "about 12 minutes", "about 2 hours". */
export function waitWords(ms) {
  const min = ms / 60000;
  if (min < 1) return 'under a minute';
  if (min < 90) { const m = Math.round(min); return `about ${m} ${m === 1 ? 'minute' : 'minutes'}`; }
  const hrs = Math.round(min / 6) / 10;
  return `about ${hrs} ${hrs === 1 ? 'hour' : 'hours'}`;
}

/** "Using 12 MB. About 280 GB free on this device." Empty when the browser does not say. */
export function storageWords({ usage, quota }) {
  if (usage === null || usage === undefined) return '';
  const used = `Longhand is using ${formatBytes(usage)} on this device.`;
  if (!quota) return used;
  return `${used} About ${formatBytes(Math.max(0, quota - usage))} is free for more recordings.`;
}
