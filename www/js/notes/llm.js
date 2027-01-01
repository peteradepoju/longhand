// Talks to the AI services that write notes: Claude, Gemini, and anything that speaks the OpenAI chat format
// (OpenAI, Groq, a custom endpoint). Each adapter sends one system text and one user text and returns the
// model's answer as text. Everything above this file is the same for every service.
//
// Keys are read from settings at call time, sent only in request headers, and never logged or put in a URL.
import { withRetry, UserError } from '../core/util.js';
import { getSetting } from '../core/settings.js';
import { ANTHROPIC, GEMINI, backendById } from './backends.js';
import { parseJsonLoose, unwrapNotes, NotesParseError } from './validate.js';
import { NOTES_SCHEMA, RETRY_NOTE } from './prompts.js';

/** A failed request, before it is turned into words for the user. */
class ApiError extends Error {
  constructor({ status = 0, type = '', code = '', detail = '', retryAfterMs = 0, network = false, connect = false, failedText = '' } = {}) {
    super(detail || type || `HTTP ${status}`);
    this.name = 'ApiError';
    // connect: the request never got an answer at all (as opposed to a connection that dropped part way).
    // failedText: what the model wrote, when the service turned the answer down for not being valid JSON.
    Object.assign(this, { status, type, code, detail, retryAfterMs, network, connect, failedText });
  }
}

// Out of credit looks like a rate limit on some services but waiting does not fix it, so it is not retried.
const QUOTA_CODES = new Set(['insufficient_quota', 'enforced_spend_limit_reached', 'billing_not_active']);
const isQuota = (e) => e.status === 402 || e.type === 'billing_error' || QUOTA_CODES.has(e.code);
const isRetryable = (e) => e instanceof ApiError && !isQuota(e)
  && (e.network || e.status === 408 || e.status === 425 || e.status === 429 || e.status >= 500);

const isAbort = (e) => e?.name === 'AbortError';

function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const t = setTimeout(done, ms);
    function done() { signal?.removeEventListener('abort', stop); resolve(); }
    function stop() { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); }
    signal?.addEventListener('abort', stop, { once: true });
  });
}

async function doFetch(url, init) {
  try { return await fetch(url, init); } catch (err) {
    if (isAbort(err)) throw err;
    throw new ApiError({ network: true, connect: true });   // offline, DNS, blocked by the browser: all look the same here
  }
}

function retryAfterMs(res) {
  const v = res.headers.get('retry-after');
  if (!v) return 0;
  const secs = Number(v);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const when = Date.parse(v);
  return Number.isFinite(when) ? Math.max(0, when - Date.now()) : 0;
}

/** Reads the error body of any of the three API families into one shape. */
async function httpError(res, key) {
  let body = null;
  try { body = await res.json(); } catch { /* not JSON: the status code is enough */ }
  const e = (Array.isArray(body) ? body[0]?.error : body?.error) || {};
  const details = Array.isArray(e.details) ? e.details : [];
  let status = res.status;
  // Gemini answers a wrong key with 400, which would otherwise read as "bad request".
  if (details.some((d) => d?.reason === 'API_KEY_INVALID')) status = 401;
  let detail = typeof e.message === 'string' ? e.message.replace(/\s+/g, ' ').trim() : '';
  if (key) detail = detail.split(key).join('[key]');
  return new ApiError({
    status,
    type: String(e.type || e.status || ''),
    code: String(e.details?.error_code || e.code || ''),
    detail: detail.slice(0, 240),
    retryAfterMs: retryAfterMs(res),
    failedText: typeof e.failed_generation === 'string' ? e.failed_generation : '',
  });
}

// ---------- Claude ----------

// Models that turned down the fuller request once in this session; they get the plain one from then on.
const anthropicPlain = new Set();

function anthropicHeaders(key) {
  return {
    'content-type': 'application/json',
    'x-api-key': key,
    'anthropic-version': ANTHROPIC.version,
    // Required for a call made straight from a browser with the user's own key.
    'anthropic-dangerous-direct-browser-access': 'true',
  };
}

function anthropicRequest({ key, model, system, user, enhanced }) {
  const headers = anthropicHeaders(key);
  // No temperature, top_p or top_k: current Claude models reject them. Thinking is left to the model (adaptive).
  const body = { model, max_tokens: ANTHROPIC.maxTokens, stream: true, system, messages: [{ role: 'user', content: user }] };
  if (enhanced) {
    // Holding the answer to a schema means it always parses; effort is set so the default cannot drift.
    body.output_config = { effort: ANTHROPIC.effort, format: { type: 'json_schema', schema: NOTES_SCHEMA } };
    if (ANTHROPIC.fallbackModels.includes(model)) {
      headers['anthropic-beta'] = ANTHROPIC.fallbackBeta;
      body.fallbacks = 'default';
    }
  }
  return { headers, body };
}

/** Collects a streamed Messages response. The JSON is in the last text block (an earlier one can be a cut-off draft). */
async function readAnthropicStream(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const blocks = [];
  let stop = null, finished = false, buf = '';

  const handle = (rawEvent) => {
    const data = rawEvent.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
    if (!data) return;
    let ev;
    try { ev = JSON.parse(data); } catch { return; }
    if (ev.type === 'content_block_start') blocks[ev.index] = { type: ev.content_block?.type, text: ev.content_block?.text || '' };
    else if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && blocks[ev.index]) blocks[ev.index].text += ev.delta.text;
    else if (ev.type === 'message_delta') stop = ev.delta?.stop_reason ?? stop;
    else if (ev.type === 'message_stop') finished = true;
    else if (ev.type === 'error') {
      const type = ev.error?.type || 'api_error';
      throw new ApiError({ status: type === 'overloaded_error' ? 529 : 500, type, detail: ev.error?.message || '' });
    }
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let m;
      while ((m = /\r?\n\r?\n/.exec(buf))) {
        handle(buf.slice(0, m.index));
        buf = buf.slice(m.index + m[0].length);
      }
    }
    if (buf.trim()) handle(buf);
  } catch (err) {
    if (isAbort(err) || err instanceof ApiError) throw err;
    throw new ApiError({ network: true });       // the connection dropped part way through
  }
  if (!finished && !stop) throw new ApiError({ network: true });
  const text = blocks.filter((b) => b?.type === 'text').pop()?.text || '';
  return { text, stop };
}

const ANTHROPIC_STOP = {
  end_turn: 'ok', stop_sequence: 'ok',
  max_tokens: 'max_tokens', model_context_window_exceeded: 'max_tokens',
  refusal: 'refusal',
  // The answer never matched the schema. Sending the request again can succeed, so treat it like unreadable JSON.
  schema_enforcement_failed: 'unreadable',
};

async function sendAnthropic({ key, model, system, user, signal }) {
  const once = async (enhanced) => {
    const { headers, body } = anthropicRequest({ key, model, system, user, enhanced });
    const res = await doFetch(ANTHROPIC.messagesUrl, { method: 'POST', headers, body: JSON.stringify(body), signal });
    if (!res.ok) throw await httpError(res, key);
    let out;
    if ((res.headers.get('content-type') || '').includes('text/event-stream')) out = await readAnthropicStream(res);
    else {
      const msg = await res.json();
      out = { text: (msg.content || []).filter((b) => b?.type === 'text').pop()?.text || '', stop: msg.stop_reason };
    }
    // Always look at the stop reason before the text: a refusal can arrive with half an answer.
    return { text: out.text, stop: ANTHROPIC_STOP[out.stop] || 'ok' };
  };
  if (anthropicPlain.has(model)) return once(false);
  try { return await once(true); } catch (err) {
    // A 400 can mean this model or account does not take the schema, effort or fallback settings (an older
    // model typed into Settings, for example). The plain request asks for JSON in the prompt instead.
    // A browser also reports a refused cross-origin header as a plain network failure, so when the device says
    // it is online, the request with only the four basic headers gets one chance before giving up.
    const refused = err instanceof ApiError
      && (err.status === 400 || (err.connect && globalThis.navigator?.onLine !== false));
    if (!refused) throw err;
    const out = await once(false);
    anthropicPlain.add(model);
    return out;
  }
}

// ---------- Gemini ----------

async function sendGemini({ key, model, system, user, signal }) {
  const res = await doFetch(`${GEMINI.baseUrl}/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },   // key in a header, never in the URL
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: 'user', parts: [{ text: user }] }],
      generationConfig: { responseMimeType: 'application/json' },
    }),
    signal,
  });
  if (!res.ok) throw await httpError(res, key);
  const data = await res.json();
  if (data.promptFeedback?.blockReason) return { text: '', stop: 'refusal' };
  const cand = data.candidates?.[0];
  const text = (cand?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('');
  const reason = cand?.finishReason || '';
  if (reason === 'MAX_TOKENS') return { text, stop: 'max_tokens' };
  if (reason && reason !== 'STOP' && !text) return { text, stop: 'refusal' };   // SAFETY, RECITATION and similar
  return { text, stop: 'ok' };
}

// ---------- OpenAI-compatible: OpenAI, Groq, custom ----------

function openAiBase(backend) {
  if (backend.id !== 'custom') return backend.baseUrl;
  const raw = String(getSetting('customBaseUrl') || '').trim();
  if (!raw) throw new UserError('Add the web address of your custom AI service in Settings first.');
  if (!/^https?:\/\//i.test(raw)) throw new UserError('The address of your custom AI service must start with https://. Check it in Settings.');
  return raw.replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
}

// Custom endpoints that turned down response_format once in this session.
const noJsonMode = new Set();

async function sendOpenAi({ backend, key, model, system, user, signal }) {
  const base = openAiBase(backend);
  const once = async (jsonMode) => {
    const body = { model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] };
    if (jsonMode) body.response_format = { type: 'json_object' };
    const res = await doFetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const err = await httpError(res, key);
      // In JSON mode Groq does not hand back an answer it cannot parse: it fails the request with this code.
      // That is the model writing bad JSON, not a bad request, so it takes the same path as any unreadable
      // answer: read what can be read, otherwise ask once more.
      if (jsonMode && err.status === 400 && err.code === 'json_validate_failed') return { text: err.failedText, stop: 'ok' };
      throw err;
    }
    const data = await res.json();
    const choice = data.choices?.[0];
    const msg = choice?.message || {};
    if (msg.refusal || choice?.finish_reason === 'content_filter') return { text: '', stop: 'refusal' };
    const text = Array.isArray(msg.content) ? msg.content.map((p) => p?.text || '').join('') : String(msg.content ?? '');
    return { text, stop: choice?.finish_reason === 'length' ? 'max_tokens' : 'ok' };
  };
  if (backend.id !== 'custom') return once(true);
  if (noJsonMode.has(base)) return once(false);
  try { return await once(true); } catch (err) {
    // Not every self-hosted server knows response_format. The prompt already asks for JSON only.
    if (!(err instanceof ApiError) || err.status !== 400) throw err;
    const out = await once(false);
    noJsonMode.add(base);
    return out;
  }
}

// ---------- shared ----------

function requireKey(backend) {
  const key = getSetting(backend.keySetting);
  if (!key) throw new UserError(`Add your ${backend.label} key in Settings first.`);
  return key;
}

function send(backend, args) {
  if (backend.id === 'anthropic') return sendAnthropic(args);
  if (backend.id === 'gemini') return sendGemini(args);
  return sendOpenAi({ backend, ...args });
}

/** Turns any failure into a message a non-technical person can act on. Cancelling passes through untouched. */
export function toUserError(err, backend, model) {
  if (isAbort(err) || err instanceof UserError) return err;
  const label = backend?.label || 'the AI service';
  if (!(err instanceof ApiError)) {
    return new UserError('Something went wrong while writing the notes. Please try again. Your transcript is not affected.', { cause: err });
  }
  const opts = { cause: err, code: err.network ? 'network' : String(err.status) };
  if (err.network) return new UserError(`No connection to ${label}. Check your internet and try again. Your recording and transcript are safe on this device.`, opts);
  if (isQuota(err)) return new UserError(`Your ${label} account is out of credit or has reached its spending limit. Add credit with ${label}, or choose a different AI in Settings.`, opts);
  if (err.status === 401 || err.status === 403) return new UserError(`That ${label} key was not accepted. Check the key in Settings and try again.`, opts);
  if (err.status === 404) return new UserError(`${label} does not have a model called "${model}" for this key. Choose another model in Settings.`, opts);
  if (err.status === 413) return new UserError(`This transcript is too large for ${label} to take in one request. Choose a different AI in Settings and try again.`, opts);
  if (err.status === 429) return new UserError(`${label} is limiting how fast this key can be used, or the account is out of credit. Wait a minute and try again.`, opts);
  if (err.status === 408 || err.status >= 500) return new UserError(`${label} is busy or not responding right now. Wait a minute and try again. Your transcript is not affected.`, opts);
  const detail = err.detail ? ` It said: "${err.detail}"` : '';
  return new UserError(`${label} did not accept the request.${detail} Try a different model or AI in Settings.`, opts);
}

/** One request with patience for busy servers and rate limits. Returns { text, stop }. Throws ApiError. */
async function requestText({ backend, model, system, user, signal, retry = {} }) {
  const key = requireKey(backend);
  const tries = retry.tries ?? 4;
  return withRetry(async (i) => {
    try { return await send(backend, { key, model, system, user, signal }); } catch (err) {
      // When the service says how long to wait, wait that long before the normal backoff.
      if (isRetryable(err) && err.retryAfterMs && i < tries - 1) await abortableSleep(Math.min(err.retryAfterMs, 60000), signal);
      throw err;
    }
  }, { tries, baseMs: retry.baseMs ?? 1500, shouldRetry: isRetryable, signal });
}

/**
 * Asks the model for notes and returns the parsed JSON object.
 * An answer that cannot be read is asked for once more; after that the person is told plainly.
 * backendId: 'anthropic'|'gemini'|'openai'|'groq'|'custom'. Throws UserError, or AbortError when cancelled.
 */
export async function askForJson({ backendId, model, system, user, signal, retry }) {
  const backend = backendById(backendId);
  if (!backend) throw new UserError('That AI service is not available. Choose another in Settings.');
  if (!model) throw new UserError(`Choose a model for ${backend.label} in Settings first.`);
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const { text, stop } = await requestText({ backend, model, system, user: attempt ? user + RETRY_NOTE : user, signal, retry });
      if (stop === 'refusal') {
        throw new UserError(`${backend.label} declined to write notes for this recording. You can choose a different AI in Settings, or use Basic formatting, which needs no AI.`, { code: 'refusal' });
      }
      if (stop === 'max_tokens') {
        throw new UserError(`The notes were cut off because the answer grew too long for ${backend.label}. Try again, or choose a different model in Settings. Your transcript is not affected.`, { code: 'max_tokens' });
      }
      if (stop === 'unreadable') continue;
      try {
        // Valid JSON that holds no notes (wrapped beyond recognition, or an error object) is as unreadable as
        // broken JSON, and gets the same second attempt.
        const notes = unwrapNotes(parseJsonLoose(text));
        if (notes) return notes;
      } catch (err) { if (!(err instanceof NotesParseError)) throw err; }
    }
    throw new UserError(`${backend.label} answered in a form that could not be read, twice in a row. Try again, or choose a different AI in Settings.`, { code: 'unreadable' });
  } catch (err) {
    throw toUserError(err, backend, model);
  }
}

/**
 * Checks a key with a free "describe this model" request, so testing costs nothing.
 * Resolves { ok: true } or throws UserError.
 */
export async function checkKey({ backendId, model, signal }) {
  const backend = backendById(backendId);
  if (!backend) throw new UserError('That AI service is not available. Choose another in Settings.');
  try {
    const key = requireKey(backend);
    let url, headers;
    if (backend.id === 'anthropic') { url = `${ANTHROPIC.modelsUrl}/${encodeURIComponent(model)}`; headers = anthropicHeaders(key); }
    else if (backend.id === 'gemini') { url = `${GEMINI.baseUrl}/${encodeURIComponent(model)}`; headers = { 'x-goog-api-key': key }; }
    else { url = `${openAiBase(backend)}/models`; headers = { authorization: `Bearer ${key}` }; }
    const res = await doFetch(url, { method: 'GET', headers, signal });
    // A custom server without a model list still answered, which is all this check can learn about it.
    if (!res.ok && !(backend.id === 'custom' && res.status === 404)) throw await httpError(res, key);
    return { ok: true };
  } catch (err) {
    throw toUserError(err, backend, model);
  }
}
