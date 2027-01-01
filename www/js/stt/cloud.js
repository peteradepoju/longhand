// Cloud transcription: one stored segment per upload, straight from the browser to the provider the user chose,
// with the user's own key. Nothing passes through a server of ours.
import { getSetting } from '../core/settings.js';
import { UserError } from '../core/util.js';
import { extForMime } from '../core/platform.js';
import { wallRange, segmentSeconds, sentencesWithTimes } from './paragraphs.js';
import { cleanText, isJunkText, isNoiseText } from './text.js';

// ---------------------------------------------------------------------------------------------------------
// Every model name, price and endpoint lives in this one table so it is easy to update when providers change.
//   style 'openai'     -> OpenAI-compatible multipart endpoint at <baseUrl>/audio/transcriptions
//   style 'gemini'     -> Google generateContent with the audio inline
//   style 'elevenlabs' -> ElevenLabs speech-to-text
// pricePerHourUsd is the provider default model's list price per hour of audio (null = not known here).
// ---------------------------------------------------------------------------------------------------------
export const CLOUD_PROVIDERS = [
  {
    id: 'groq', label: 'Groq', style: 'openai',
    baseUrl: 'https://api.groq.com/openai/v1',
    defaultModel: 'whisper-large-v3-turbo',
    models: [
      { id: 'whisper-large-v3-turbo', label: 'Whisper large v3 turbo (fast, recommended)', pricePerHourUsd: 0.04 },
      { id: 'whisper-large-v3', label: 'Whisper large v3 (a little more accurate, slower)', pricePerHourUsd: 0.111 },
    ],
    responseFormat: 'verbose_json',
    pricePerHourUsd: 0.04,
    keySetting: 'key_groq', keyHelpUrl: 'https://console.groq.com/keys',
    note: 'Fast and the lowest cost. About 4 cents per hour of audio.',
    supportsSpeakers: false,
  },
  {
    id: 'openai', label: 'OpenAI', style: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-transcribe',
    models: [{ id: 'gpt-transcribe', label: 'GPT Transcribe', pricePerHourUsd: 0.27 }],
    responseFormat: 'json',           // this model returns text only; times are estimated from sentence position
    pricePerHourUsd: 0.27,
    keySetting: 'key_openai', keyHelpUrl: 'https://platform.openai.com/api-keys',
    note: 'Very accurate. About 27 cents per hour of audio. Paragraph times are estimated.',
    supportsSpeakers: false,
  },
  {
    id: 'gemini', label: 'Google Gemini', style: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-3.5-flash-lite',
    models: [
      { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite (recommended)', pricePerHourUsd: null },
      { id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash', pricePerHourUsd: null },
    ],
    pricePerHourUsd: null,
    keySetting: 'key_gemini', keyHelpUrl: 'https://aistudio.google.com/apikey',
    note: 'One key covers both transcription and notes. Times are approximate.',
    supportsSpeakers: false,
  },
  {
    id: 'elevenlabs', label: 'ElevenLabs', style: 'elevenlabs',
    baseUrl: 'https://api.elevenlabs.io/v1',
    defaultModel: 'scribe_v2',
    models: [{ id: 'scribe_v2', label: 'Scribe v2', pricePerHourUsd: 0.2 }],
    pricePerHourUsd: 0.2,
    keySetting: 'key_elevenlabs', keyHelpUrl: 'https://elevenlabs.io/app/settings/api-keys',
    note: 'The only choice that labels who is speaking. Speaker numbers start again in each part of a long recording. About 20 cents per hour of audio.',
    supportsSpeakers: true,
  },
  {
    id: 'custom', label: 'Custom service', style: 'openai',
    baseUrl: '',                      // read from settings.customBaseUrl at call time
    defaultModel: 'whisper-1',
    models: [],                       // free text: whatever settings.cloudModel says
    responseFormat: 'verbose_json',
    pricePerHourUsd: null,
    keySetting: 'key_custom', keyHelpUrl: '',
    note: 'Any OpenAI-compatible transcription address, for example one run by your own IT team.',
    supportsSpeakers: false,
  },
];

const GEMINI_INSTRUCTION = [
  'Transcribe this English audio word for word.',
  'Do not summarise, do not translate, do not tidy up what was said and do not add anything that was not said.',
  'Return only JSON: an array of objects {"start": number, "end": number, "text": string}, one object per sentence',
  'or short passage, in order. start and end are seconds from the beginning of this audio file.',
  'If there is no speech, return [].',
].join(' ');

const UPLOAD_TRIES = 4;

export function providerById(id) {
  const p = CLOUD_PROVIDERS.find((x) => x.id === id);
  if (!p) throw new UserError('That transcription service is not available. Pick another one in Settings.');
  return p;
}

/** Model to use: an explicit choice, then the saved setting when it belongs to this provider, then the default. */
export function resolveCloudModel(provider, explicit) {
  const p = providerById(provider);
  if (explicit) return explicit;
  const saved = getSetting('cloudProvider') === p.id ? cleanText(getSetting('cloudModel')) : '';
  if (p.id === 'custom') return saved || p.defaultModel;
  // A model name left over from another provider would only produce a confusing "not found" error.
  return saved && p.models.some((m) => m.id === saved) ? saved : p.defaultModel;
}

export function priceFor(provider, model) {
  const p = providerById(provider);
  const m = p.models.find((x) => x.id === model);
  return m && m.pricePerHourUsd != null ? m.pricePerHourUsd : p.pricePerHourUsd;
}

function baseUrlOf(p) {
  if (p.id !== 'custom') return p.baseUrl;
  const raw = cleanText(getSetting('customBaseUrl')).replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s/]+/i.test(raw)) {
    throw new UserError('Add the address of your custom transcription service in Settings. It should start with https://', { code: 'no-endpoint' });
  }
  return raw;
}

function keyOf(p) {
  const key = String(getSetting(p.keySetting) || '').trim();
  // A custom endpoint on a private network may not need a key at all.
  if (!key && p.id !== 'custom') {
    throw new UserError(`Add your ${p.label} key in Settings first. The Help page shows how to get one in three steps.`, { code: 'no-key' });
  }
  return key;
}

function authHeaders(p, key) {
  if (p.style === 'gemini') return { 'x-goog-api-key': key };
  if (p.style === 'elevenlabs') return { 'xi-api-key': key };
  return key ? { Authorization: `Bearer ${key}` } : {};
}

// ---------- errors ----------

const abortError = () => new DOMException('Aborted', 'AbortError');

/** Short provider explanation for the rare errors we have no wording for. The key is scrubbed just in case. */
async function providerDetail(res, key) {
  let text = '';
  try { text = await res.text(); } catch { return { detail: '', status: '' }; }
  let detail = text, status = '';
  try {
    const j = JSON.parse(text);
    const d = j?.error ?? j?.detail ?? j;
    detail = typeof d === 'string' ? d : (d?.message || '');
    status = String(d?.status || d?.code || d?.type || '');
    // Google puts the precise reason (for example API_KEY_INVALID) in a details list.
    const reasons = Array.isArray(d?.details) ? d.details.map((x) => x?.reason).filter(Boolean) : [];
    if (reasons.length) status = `${status} ${reasons.join(' ')}`.trim();
  } catch { /* not JSON: keep the raw text */ }
  detail = cleanText(detail).replace(/<[^>]*>/g, ' ');
  if (key) detail = detail.split(key).join('[key]');
  return { detail: detail.slice(0, 160), status };
}

async function httpError(p, res, key) {
  const { detail, status } = await providerDetail(res, key);
  const e = describeHttpError(p, res, detail, status);
  e.httpStatus = res.status;
  e.providerStatus = status;       // the provider's own short code, e.g. "missing_permissions"
  return e;
}

function describeHttpError(p, res, detail, status) {
  const code = res.status;
  const outOfCredit = /quota_exceeded|insufficient_quota|billing|credit/i.test(status + ' ' + detail);
  if (code === 402 || (outOfCredit && code !== 429)) {
    return new UserError(`Your ${p.label} account is out of credit. Top it up on the ${p.label} website, then try again. Your recording is safe.`, { code: 'credit' });
  }
  // Google answers a wrong key with 400, not 401.
  const badKey = /API_KEY_INVALID|API key not valid|invalid api key|incorrect api key/i.test(status + ' ' + detail);
  if (code === 401 || code === 403 || (code === 400 && badKey)) {
    return new UserError(`That key was not accepted. Check your ${p.label} key in Settings and try again.`, { code: 'auth' });
  }
  if (code === 429) {
    const e = new UserError(`${p.label} says you have reached its rate limit or run out of credit. Wait a minute and try again, or check your ${p.label} account.`, { code: 'rate' });
    e.retryable = true;
    const wait = Number(res.headers.get('retry-after'));
    e.retryAfterMs = Number.isFinite(wait) && wait > 0 ? Math.min(wait, 20) * 1000 : 0;
    return e;
  }
  if (code >= 500) {
    const e = new UserError(`${p.label} is having trouble right now. Try again in a few minutes. Your recording is safe.`, { code: 'server' });
    e.retryable = true;
    return e;
  }
  if (code === 404) {
    return new UserError(`${p.label} did not recognise the model or address. Check the transcription choices in Settings.`, { code: 'not-found' });
  }
  if (code === 413) {
    return new UserError(`This part of the recording is too large for ${p.label}. Try transcribing on this device instead.`, { code: 'too-large' });
  }
  const e = new UserError(`${p.label} could not process this part of the recording.${detail ? ' It said: ' + detail : ''}`, { code: 'rejected' });
  // Only when the service itself says the file is the problem. A 400 is also what a rejected model name or
  // setting gets, and treating that as bad audio would quietly leave a hole in the transcript.
  e.badAudio = code === 415 || ((code === 400 || code === 422) && BAD_MEDIA.test(status + ' ' + detail));
  return e;
}

const BAD_MEDIA = /could not (?:be )?(?:decoded?|read)|(?:invalid|unsupported|corrupt(?:ed)?|unrecogni[sz]ed|malformed|empty|unreadable)[\w\s-]{0,24}(?:audio|file|media|format)|(?:audio|file|media)[\w\s-]{0,24}(?:invalid|unsupported|corrupt(?:ed)?|too short|empty|unreadable|could not be (?:decoded|processed|read)|is not valid)|no audio|invalid_file|invalid_content|unsupported_format/i;

/** Waits ms, or rejects at once when the job is cancelled. */
function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError()); return; }
    const onAbort = () => { clearTimeout(timer); reject(abortError()); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** fetch with the shared error wording, retried on rate limits, server errors and dropped connections. */
async function send(p, key, makeRequest, { signal, tries = UPLOAD_TRIES, retryBaseMs = 1500 } = {}) {
  const attempt = async () => {
    if (signal?.aborted) throw abortError();
    const { url, init } = makeRequest();
    let res;
    try {
      res = await fetch(url, { ...init, signal });
    } catch (err) {
      if (signal?.aborted || err?.name === 'AbortError') throw abortError();
      const e = new UserError('No connection. Check the internet and try again. Your recording is safe on this device.', { code: 'network', cause: err });
      e.retryable = true;
      throw e;
    }
    if (res.ok) return res;
    throw await httpError(p, res, key);
  };
  // The retry loop lives here (not core withRetry) so that every wait ends the moment the job is cancelled.
  for (let i = 0; ; i++) {
    try {
      return await attempt();
    } catch (err) {
      if (err?.name === 'AbortError' || i >= tries - 1 || err?.retryable !== true) throw err;
      // Providers often say exactly how long to wait; honour it (capped) on top of the normal backoff.
      await abortableSleep((err.retryAfterMs || 0) + retryBaseMs * 2 ** i + Math.random() * 400, signal);
    }
  }
}

async function readJson(p, res) {
  try { return await res.json(); } catch (err) {
    throw new UserError(`${p.label} sent back something unexpected. Try again in a minute.`, { code: 'bad-response', cause: err });
  }
}

// ---------- request building ----------

/** Names glossary plus the tail of the previous segment: keeps spellings and sentence flow consistent. */
export function buildPrompt(prevText) {
  let glossary = cleanText(getSetting('glossary')).slice(0, 400);
  let tail = cleanText(prevText);
  if (tail.length > 200) {
    tail = tail.slice(-200);
    tail = tail.slice(tail.indexOf(' ') + 1);      // do not start in the middle of a word
  }
  if (glossary && !/[.!?]$/.test(glossary)) glossary += '.';
  return [glossary, tail].filter(Boolean).join(' ');
}

function segmentFile(p, seg) {
  let ext = extForMime(seg.mime);
  let type = seg.mime || 'audio/webm';
  // Whisper-style endpoints decide by file name and do not list ".aac" (what the phone apps record), although
  // they decode the audio inside it. Sending the same bytes under an accepted name gets it through.
  if (p.style === 'openai' && ext === 'aac') { ext = 'm4a'; type = 'audio/mp4'; }
  const name = `segment-${String((seg.idx ?? 0) + 1).padStart(4, '0')}.${ext}`;
  return new File([seg.data], name, { type });
}

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// ---------- response parsing (all times are seconds inside the segment file) ----------

const toItem = (seg, start, end, text, speaker = null) => ({ ...wallRange(seg, start, end), text: cleanText(text), speaker });

/** A block of text with no times: one item per sentence, times estimated from position in the text. */
function itemsFromPlainText(seg, text, duration) {
  if (isJunkText(text)) return [];   // the whole answer is one of the lines models invent for silence
  // Sentence by sentence only wordless bits are dropped: a short real sentence such as "You." stays.
  return sentencesWithTimes(text, 0, duration)
    .filter((s) => !isNoiseText(s.text))
    .map((s) => toItem(seg, s.start, s.end, s.text));
}

function parseOpenAiStyle(seg, json) {
  const duration = segmentSeconds(seg) || Number(json?.duration) || 0;
  const segments = Array.isArray(json?.segments) ? json.segments : [];
  if (segments.length) {
    const items = [];
    for (const s of segments) {
      if (isJunkText(s?.text, s)) continue;
      const start = Math.max(0, Number(s.start) || 0);
      const end = Math.max(start, Number(s.end) || start);
      items.push(toItem(seg, start, end, s.text));
    }
    return items;
  }
  return itemsFromPlainText(seg, json?.text ?? '', duration);
}

/** "12.5", 12.5 or "01:12.5" -> seconds, or NaN. */
function toSeconds(v) {
  if (typeof v === 'number') return v;
  if (typeof v !== 'string') return NaN;
  if (v.includes(':')) return v.split(':').reduce((acc, part) => acc * 60 + parseFloat(part), 0);
  return parseFloat(v);
}

/** Models sometimes wrap JSON in a code fence or cut it short. Recover what is complete. */
function parseLooseArray(text) {
  const t = String(text || '').replace(/^\s*```(?:json)?/i, '').replace(/```\s*$/, '').trim();
  try {
    const j = JSON.parse(t);
    if (Array.isArray(j)) return j;
    if (Array.isArray(j?.segments)) return j.segments;
    if (Array.isArray(j?.items)) return j.items;
  } catch { /* fall through to salvage */ }
  const out = [];
  for (const m of t.match(/\{[^{}]*\}/g) || []) { try { out.push(JSON.parse(m)); } catch { /* skip a broken object */ } }
  return out;
}

function parseGemini(p, seg, json) {
  const cand = json?.candidates?.[0];
  const text = (cand?.content?.parts || []).map((x) => x?.text || '').join('');
  const finish = cand?.finishReason || '';
  if (!text.trim()) {
    const reason = json?.promptFeedback?.blockReason || finish;
    if (reason && reason !== 'STOP') {
      throw new UserError(`${p.label} declined to transcribe part of this recording. Try another transcription service for this one.`, { code: 'blocked' });
    }
    return [];
  }
  if (finish && finish !== 'STOP') {
    // The answer stops part way (length limit, or a filter that cuts in on well-known text such as scripture).
    // What did arrive looks complete, so saving it would lose the rest of this part without anyone knowing.
    throw new UserError(`${p.label} stopped part way through one part of this recording, so that part was not saved. Try again, or choose another transcription service for this recording.`, { code: 'cut-short' });
  }
  const duration = segmentSeconds(seg);
  let rows = parseLooseArray(text).filter((r) => r && !isNoiseText(r.text));
  if (rows.length === 1 && isJunkText(rows[0].text)) rows = [];   // the whole answer is an invented line
  if (!rows.length) return [];
  // Gemini's times are its own estimate. Use them only when they are plausible; otherwise fall back to position.
  let last = 0, plausible = true;
  const timed = rows.map((r) => {
    const start = toSeconds(r.start), end = toSeconds(r.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < last - 1 || end < start || (duration && start > duration + 2)) plausible = false;
    last = Number.isFinite(start) ? start : last;
    return { start, end, text: r.text };
  });
  if (!plausible) return itemsFromPlainText(seg, rows.map((r) => cleanText(r.text)).join(' '), duration);
  return timed.map((r) => toItem(seg, r.start, duration ? Math.min(r.end, duration) : r.end, r.text));
}

/**
 * ElevenLabs numbers speakers afresh in every upload: "speaker_0" is whoever it tells apart first in that
 * file. Each part of a recording is its own upload, so the same number can be a different person in the next
 * part. The label says which part it belongs to, so nobody (reader or notes AI) takes "Speaker 1" in two parts
 * for one person. The first part keeps the short form, which is all a short recording ever shows.
 */
const speakerLabel = (id, seg) => {
  if (id == null || id === '') return null;
  const n = /(\d+)\s*$/.exec(String(id));
  const name = n ? `Speaker ${Number(n[1]) + 1}` : String(id);
  const part = (Number(seg?.idx) || 0) + 1;
  return part > 1 ? `Part ${part}, ${name}` : name;
};

/** ElevenLabs returns words. Group them into one item per sentence, breaking whenever the speaker changes. */
function parseElevenLabs(seg, json) {
  const words = Array.isArray(json?.words) ? json.words : [];
  if (!words.length) return itemsFromPlainText(seg, json?.text ?? '', segmentSeconds(seg));
  const items = [];
  let cur = null;
  const flush = () => {
    if (cur && !isNoiseText(cur.text)) items.push(toItem(seg, cur.start, cur.end, cur.text, speakerLabel(cur.speaker, seg)));
    cur = null;
  };
  for (const w of words) {
    if (w?.type === 'audio_event') continue;                     // "(laughter)" and the like
    if (w?.type === 'spacing') { if (cur) cur.text += w.text ?? ' '; continue; }
    const start = Number(w.start) || 0, end = Math.max(start, Number(w.end) || start);
    const speaker = w.speaker_id ?? null;
    if (cur && (speaker !== cur.speaker || start - cur.end > 2)) flush();
    if (!cur) cur = { start, end, text: '', speaker };
    if (cur.text && !/\s$/.test(cur.text)) cur.text += ' ';      // some responses carry no spacing entries
    cur.text += w.text ?? '';
    cur.end = end;
    if (/[.!?\u2026]["'\u201d\u2019)]*$/.test(w.text ?? '')) flush();
  }
  flush();
  return items;
}

// ---------- the one entry point used by the job runner ----------

/**
 * Upload one stored segment and return its transcript items with wall-clock times.
 * seg is a full Segment (with data). prevText is the text of the segment before it, if known.
 */
export async function transcribeSegmentCloud(seg, { provider, model, prevText = '', signal, retryBaseMs } = {}) {
  const p = providerById(provider);
  const key = keyOf(p);
  const base = baseUrlOf(p);
  const opts = { signal, retryBaseMs };

  if (p.style === 'gemini') {
    const glossary = cleanText(getSetting('glossary')).slice(0, 400);
    const instruction = GEMINI_INSTRUCTION + (glossary ? ` These names and terms may come up, spell them this way: ${glossary}` : '');
    // Built once: base64 of a five minute segment is well under a megabyte.
    const body = JSON.stringify({
      contents: [{ role: 'user', parts: [
        { text: instruction },
        { inline_data: { mime_type: (seg.mime || 'audio/webm').split(';')[0], data: toBase64(seg.data) } },
      ] }],
      generationConfig: { temperature: 0, responseMimeType: 'application/json' },
    });
    // A cut-short answer is often a one-off, so ask once more before giving up on this part.
    for (let attempt = 0; ; attempt++) {
      const res = await send(p, key, () => ({
        url: `${base}/models/${encodeURIComponent(model)}:generateContent`,   // the key goes in a header, never here
        init: { method: 'POST', headers: { ...authHeaders(p, key), 'content-type': 'application/json' }, body },
      }), opts);
      try {
        return parseGemini(p, seg, await readJson(p, res));
      } catch (err) {
        if (err?.code !== 'cut-short' || attempt >= 1) throw err;
      }
    }
  }

  if (p.style === 'elevenlabs') {
    const res = await send(p, key, () => {
      const form = new FormData();
      form.append('file', segmentFile(p, seg));
      form.append('model_id', model);
      form.append('language_code', 'en');
      form.append('diarize', 'true');
      form.append('timestamps_granularity', 'word');
      form.append('tag_audio_events', 'false');
      return { url: `${base}/speech-to-text`, init: { method: 'POST', headers: authHeaders(p, key), body: form } };
    }, opts);
    return parseElevenLabs(seg, await readJson(p, res));
  }

  const prompt = buildPrompt(prevText);
  const res = await send(p, key, () => {
    const form = new FormData();
    form.append('file', segmentFile(p, seg));
    form.append('model', model);
    form.append('language', 'en');
    form.append('temperature', '0');
    form.append('response_format', p.responseFormat);
    if (p.responseFormat === 'verbose_json') form.append('timestamp_granularities[]', 'segment');
    if (prompt) form.append('prompt', prompt);
    return { url: `${base}/audio/transcriptions`, init: { method: 'POST', headers: authHeaders(p, key), body: form } };
  }, opts);
  return parseOpenAiStyle(seg, await readJson(p, res));
}

/**
 * Check a saved key with the cheapest read-only call each provider offers.
 * Resolves { ok: true } or throws a UserError that says what is wrong.
 */
export async function testCloudKey(provider) {
  const p = providerById(provider);
  const key = keyOf(p);
  const base = baseUrlOf(p);
  const url = p.style === 'elevenlabs' ? `${base}/user` : `${base}/models`;
  try {
    await send(p, key, () => ({ url, init: { method: 'GET', headers: authHeaders(p, key) } }), { tries: 1 });
  } catch (err) {
    // ElevenLabs keys can be limited to speech to text only. Such a key is real, it just may not read the account.
    if (p.style === 'elevenlabs' && /missing_permissions/i.test(err?.providerStatus || '')) {
      return { ok: true, note: 'This key is limited, which is fine as long as it allows speech to text.' };
    }
    // The upload wording ("your recording is safe") makes no sense on the Settings screen.
    if (err?.code === 'network') {
      throw new UserError('The key could not be checked because there is no connection. Check the internet and try again.', { code: 'network', cause: err });
    }
    throw err;
  }
  return { ok: true };
}
