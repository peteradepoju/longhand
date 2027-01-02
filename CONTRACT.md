# Longhand: build contract

Longhand is a static, installable web app (PWA) that records speech for very long durations at a very
small file size, transcribes it (cloud or fully on-device, the user's choice per recording) and produces a
structured transcript with meeting notes or sermon notes. It is also wrapped with Capacitor for native
iPhone and Android builds, because a web app cannot record with the phone screen locked.

Audience: non-technical people (a brand strategist, her clients, a church team). English only.

This file is the single source of truth for module boundaries. Every module must implement exactly the
exports listed here. If you need something from another module that is not listed, do NOT invent it:
build against what is listed and note the gap in your report.

## Ground rules

- Plain ES modules, no bundler, no TypeScript, no framework. Everything under `www/` is served as-is.
- No runtime CDN. Libraries are vendored in `www/vendor/` (already present, see "Vendored libraries").
- No inline scripts or inline event handlers (a strict Content-Security-Policy is set in index.html).
- All user-visible or model-produced text goes into the DOM with `textContent`, never `innerHTML`.
- Never log, export or upload API keys. Keys are read with `getSetting('key_<provider>')`.
- Errors meant for the user: throw `UserError` (core/util.js) with a plain-English message that says what
  happened and what to do. No jargon, no stack traces in the UI.
- Never hold a whole long recording in memory. Work one segment at a time (a segment is a few minutes).
- Copy tone: warm, plain, direct. No exclamation marks, no em dashes, no hype words.
- Comment the why, not the what. Keep files focused; split a file when it passes roughly 400 lines.
- Do not edit files owned by another module (ownership below). `www/js/core/*` is finished and read-only.

## Files and ownership

```
www/index.html, www/css/*, www/js/app.js, www/js/ui/*      -> UI module
www/manifest.webmanifest, www/sw.js, www/icons/*           -> UI module
www/js/core/{events,util,platform,settings,db}.js          -> DONE, read-only for everyone
www/js/recorder/*                                          -> Recorder module
www/js/stt/*                                               -> Transcription module
www/js/notes/*                                             -> Notes module
www/js/export/*                                            -> Export module
plugins/recorder-bridge/*, ios/*, android/*, capacitor.config.json, .github/*, fastlane/*, docs/native.md -> Native module
tests/*                                                    -> each module adds tests/<module>.spec.mjs (see Testing)
```

## Core (already written, read the files)

- `core/events.js`: `Emitter` class (`on` returns an unsubscribe function, `off`, `emit`), and `bus`.
  Bus events: `recordings-changed {id?}`, `transcript-changed {recId}`, `notes-changed {recId}`,
  `settings-changed {key}`, `toast {message, kind:'info'|'error'|'success'}`.
- `core/util.js`: `APP_NAME`, `newId`, `formatDuration`, `formatDurationWords`, `formatBytes`, `formatClock`,
  `formatDate`, `fileStem`, `sleep`, `concatBuffers`, `mapLimit`, `withRetry`, `UserError`, `escapeHtml`.
- `core/platform.js`: `isNative`, `isIOS`, `isAndroid`, `isPhone`, `isStandalone`, `isSafari`, `supports.*`,
  `pickRecordingMime`, `extForMime`.
- `core/settings.js`: `DEFAULTS`, `loadSettings()` (call once at startup), `getSetting`, `getAllSettings`,
  `setSetting`, `forgetAllKeys`, `hasKey(provider)`.
- `core/db.js`: recordings (`putRecording`, `getRecording`, `listRecordings`, `patchRecording`, `deleteRecording`),
  live chunks (`appendChunk`, `getChunks`, `deleteChunks`, `listChunkSegments`), segments (`putSegment`,
  `getSegment`, `listSegmentMeta`), transcripts (`putTranscriptPart`, `listTranscriptParts`, `clearTranscript`),
  notes (`putNotes`, `getNotes`, `clearNotes`), `kvGet/kvSet/kvDelete`, `storageInfo`, `requestPersist`.

## Record shapes

```js
Recording = {
  id, title, kind: 'meeting'|'sermon'|'other', mode: 'session'|'allday',
  createdAt, endedAt /* ms or null */, status: 'recording'|'interrupted'|'done',
  elapsedMs,      // wall-clock time from start to end
  audioMs,        // audio actually kept (less than elapsedMs when silence is skipped or recording was interrupted)
  bytes, mime, bitrate, skipSilence /* bool */, segmentCount,
  gaps: [{ at, reason, resumedAt /* ms or null */ }],   // interruptions, shown in the transcript
  heartbeatAt,    // updated every ~10 s while recording; used to detect a crash
  source: 'web'|'native',
  transcript: { status: 'none'|'running'|'partial'|'done'|'error', engine: 'cloud'|'device'|null,
                provider: string|null, model: string|null, segmentsDone: number, updatedAt, error: string|null },
  notes: { status: 'none'|'running'|'done'|'error', backend: string|null, model: string|null, updatedAt, error: string|null },
}

Segment = {                      // one standalone, independently decodable audio file
  recId, idx,                    // idx starts at 0
  startWall, endWall,            // wall-clock ms of first and last audio in this file
  audioMs, bytes, mime,
  timeline: [{ t, wall }],       // t = seconds from the start of THIS file's audio, wall = wall-clock ms at that point.
                                 // First entry is {t:0, wall:startWall}. A new entry is added whenever recording
                                 // resumes after skipped silence or a pause, so audio time maps back to real time.
  truncated: false,              // true when rebuilt from leftover chunks after a crash
  data: ArrayBuffer,
}

TranscriptPart = {               // one per segment, written as soon as that segment is transcribed (this is how jobs resume)
  recId, segIdx, engine: 'cloud'|'device', provider, model, at,
  items: [{ startWall, endWall, text, speaker /* string or null */ }],   // in time order; empty array for a silent segment
}

Paragraph = { id /* 'P0001' */, startWall, endWall, text, speaker /* or null */, aside /* bool */ }  // derived, never stored
// aside: a labelled voice that is not the one speaking longest in that part of the recording. Worked out per
// part, because the services that label voices number them afresh in every upload. Always false when the part
// has one voice or none, so a provider without speaker labels never marks anything. Ids are assigned before
// asides are considered, so turning the setting below on or off never moves a paragraph id.

StructuredNotes = {
  generated_by: 'ai'|'basic', backend, model, kind: 'meeting'|'sermon'|'other',
  title: string, summary: string,                       // summary is '' when generated_by is 'basic'
  topics: [{ title, start_para, end_para }],           // paragraph ids, inclusive, covering the whole transcript in order
  key_points: [{ text, para_ids: [] }],
  decisions: [{ text, para_ids: [] }],
  action_items: [{ task, owner /* '' if unknown */, due /* '' if unknown */, para_ids: [] }],
  sermon: null | {
    scripture_refs: [{ ref /* 'Hebrews 6:19' */, para_id }],
    main_points: [{ text, para_ids: [] }],
    quotes: [{ para_id, text /* exact substring of that paragraph */ }],
  },
}
```

`audio time -> wall clock` helper lives in the Transcription module and is exported for others:
`wallAt(segmentMeta, tSeconds)` uses the last timeline entry with `entry.t <= tSeconds`.

## Recorder module: `www/js/recorder/index.js`

```js
export function getRecorder()            // singleton; WebRecorder, or NativeRecorder when isNative()
// Recorder extends Emitter
recorder.state                           // 'idle'|'recording'|'paused'|'interrupted'
recorder.current                         // the live Recording object or null
await recorder.start({ title, kind, mode })   // returns recId. Reads bitrate, segmentMinutes, skipSilence, keepScreenOn from settings.
recorder.pause(); recorder.resume()
await recorder.stop()                    // finalizes the last segment, returns the finished Recording
await recorder.recoverInterrupted()      // call once at app start: turns leftover chunks of crashed sessions into
                                         // truncated segments, marks those recordings 'interrupted' then 'done',
                                         // returns the list of recovered Recordings
// events
'state'        { state }
'tick'         { elapsedMs, audioMs, bytes }                 // about once a second
'level'        { rms /* 0..1 */, speaking /* bool */ }       // about 10 per second, for the meter
'segment'      { recId, idx }                                // a segment was finalized and stored
'interrupted'  { reason }                                    // mic lost, app backgrounded on a phone, etc. (plain-English reason)
'resumed'      {}
'error'        { error }
```

Web implementation requirements (verified facts from research and from a measurement on this machine):

- `getUserMedia({audio:{channelCount:1, echoCancellation:false, noiseSuppression:false, autoGainControl:true}})`.
  Room recordings (a sermon from a distance, a meeting table) need AGC on and the call-oriented filters off.
- Route: mic source -> (a) energy VAD in an AudioWorklet on the undelayed signal, and (b) DelayNode(0.6 s) ->
  MediaStreamAudioDestinationNode -> MediaRecorder. The delay means speech onsets are not clipped when the
  recorder is resumed after skipped silence.
- `new MediaRecorder(stream, { mimeType: pickRecordingMime(), audioBitsPerSecond: bitrate })`, `start(2000)`.
  Chromium honours 12000 bps for Opus (measured: 10.8 kbps actual, about 5 MB per hour). Every `dataavailable`
  blob is written immediately with `appendChunk` (crash loses at most about 2 s).
- Rotation: only the first blob of a MediaRecorder has the container header, so each segment must come from
  its own MediaRecorder run. After `segmentMinutes`, rotate at the next quiet moment (or at most 30 s later):
  start recorder B on the same stream, then stop recorder A. On A's stop, read its chunks, join them with
  `concatBuffers` and store with `putSegment` (which also deletes the chunks).
- Skip silence (settings.skipSilence 'always', or 'allday' when mode is 'allday'): when the VAD has heard no
  speech for 3 s, `mediaRecorder.pause()`; on speech, `resume()` and push `{t, wall}` to the segment timeline
  (t = audio seconds recorded so far in this segment, tracked by summing the un-paused time). Never skip
  silence shorter than 3 s, so natural pauses stay in the audio.
- Keep alive: Screen Wake Lock while recording when settings.keepScreenOn (re-request on every
  visibilitychange to visible); Web Lock `longhand-recorder` held for the whole session (single writer, and it
  tells Chromium not to freeze the tab); heartbeat every 10 s via `patchRecording(id, {heartbeatAt, elapsedMs, audioMs, bytes})`.
- Watchdog: track `ended`/`mute`/`unmute`, `AudioContext.onstatechange` (`suspended`, `interrupted`),
  `visibilitychange`, `pagehide`, `devicechange`. On interruption: finalize the current segment, push a gap
  `{at, reason, resumedAt:null}`, emit 'interrupted'. On return: `audioCtx.resume()`; if the track ended or stays
  muted for 3 s, call getUserMedia again; start a new segment, set `resumedAt`, emit 'resumed'.
- Call `requestPersist()` on the first recording.
- `recorder/native-recorder.js` implements the same interface on top of the Capacitor plugin `RecorderBridge`
  (see Native module). In the web build it must not be imported unless `isNative()` (use dynamic `import()`).

## Transcription module: `www/js/stt/index.js`

```js
export const CLOUD_PROVIDERS   // [{ id, label, defaultModel, models:[{id,label}], pricePerHourUsd /* number or null */,
                               //    keySetting /* 'key_groq' */, keyHelpUrl, note, supportsSpeakers }]
export const DEVICE_MODELS     // [{ id, label, sizeMb, note, hfRepo }]
export async function transcribeRecording(recId, { engine, provider, model, redo = false, onProgress, signal } = {})
      // engine 'cloud'|'device'. Missing provider/model come from settings. Resumable: segments that already
      // have a TranscriptPart are skipped unless redo. Writes one TranscriptPart per segment, keeps
      // Recording.transcript up to date (status running -> done, or error with a plain message), and emits
      // bus 'transcript-changed'. onProgress({ phase: 'model'|'transcribing', done, total, message, fraction })
export async function getParagraphs(recId)        // Paragraph[] built deterministically from the stored parts
export function buildParagraphs(parts)            // pure function, exported for tests: merges items into paragraphs
                                                  // and marks each one's `aside` (see Paragraph above)
                                                  // (new paragraph on a pause over 2 s, a speaker change, or after ~90 words
                                                  // at a sentence end); ids 'P0001'...
export function wallAt(segmentMeta, tSeconds)
export async function estimateJob(recId, { engine, provider })   // { audioMs, segments, costUsd /* null for device */ }
export async function deviceSupport()             // { webgpu: bool, recommendedModel, warning /* '' or plain text */ }
export async function testCloudKey(provider)      // resolves { ok:true } or throws UserError explaining the problem
```

Cloud adapters (`stt/cloud.js`), plain `fetch` + FormData, the user's key from settings:

- `groq` (default): POST `https://api.groq.com/openai/v1/audio/transcriptions`, `Authorization: Bearer`,
  fields `file`, `model=whisper-large-v3-turbo`, `language=en`, `temperature=0`, `response_format=verbose_json`,
  `timestamp_granularities[]=segment`, `prompt` = glossary + last ~200 characters of the previous segment's text.
  About $0.04 per audio hour.
- `openai`: same shape at `https://api.openai.com/v1/audio/transcriptions`. Default model `gpt-transcribe`
  (research: `whisper-1` and the `gpt-4o-*-transcribe` family are scheduled to shut down on 26 Feb 2027).
  Request `response_format=json`; when the response has no segments, treat the whole segment file as one item
  and split it into sentences with times interpolated by character position. About $0.27 per hour.
- `custom`: OpenAI-compatible endpoint at `settings.customBaseUrl` with `settings.cloudModel` and `key_custom`.
- `gemini`: POST `https://generativelanguage.googleapis.com/v1beta/models/<model>:generateContent`, key in the
  `x-goog-api-key` header (never in the URL), inline base64 audio part plus an instruction to transcribe
  verbatim and return JSON `[{start, end, text}]` (seconds). Default model `gemini-3.5-flash-lite`. One key also
  covers notes. Times are approximate.
- `elevenlabs`: POST `https://api.elevenlabs.io/v1/speech-to-text`, header `xi-api-key`, fields `file`,
  `model_id=scribe_v2`, `language_code=en`, `diarize=true`, `timestamps_granularity=word`. Group words into
  items by speaker and sentence. About $0.20 per hour. The only provider with speaker labels.
- Each upload is one stored segment (`new File([seg.data], 'segment-0001.<ext>', {type: seg.mime})`).
  2 uploads in parallel, `withRetry` on 429/5xx/network errors, honour `signal`.
- Map every provider time (seconds within the segment file) to wall clock with `wallAt`.
- Drop obvious Whisper silence hallucinations ("Thank you for watching", "Thanks for watching", a lone "you")
  and segments with `no_speech_prob > 0.6` and `avg_logprob < -1`.
- HTTP 401/403 -> UserError "That key was not accepted..."; 429 -> "rate limit / out of credit" wording;
  network failure -> "No connection...".
- All model names and endpoints live in one table at the top of the file so they are easy to update.

On-device engine (`stt/device.js` + `stt/device-worker.js`, a module Worker):

- `import { pipeline, env } from '../../vendor/transformers/transformers.min.js'`.
  Set `env.backends.onnx.wasm.wasmPaths` to the vendored files under `vendor/ort/` (an absolute URL built from
  `import.meta.url`). Models download from Hugging Face on first use and are cached by the browser
  (`env.allowRemoteModels = true`, `env.useBrowserCache = true`); if `www/models/<repo>/config.json` exists
  (HEAD request) use local files instead (`env.localModelPath`, `env.allowLocalModels = true`).
- Models: `moonshine-tiny` (`onnx-community/moonshine-tiny-ONNX`), `moonshine-base`
  (`onnx-community/moonshine-base-ONNX`, default on laptops), `whisper-base.en` (`onnx-community/whisper-base.en`).
  'auto' = moonshine-base with WebGPU, moonshine-tiny otherwise.
- Backend: WebGPU when `navigator.gpu.requestAdapter()` returns an adapter (dtype
  `{encoder_model:'fp32', decoder_model_merged:'q4'}`), else WASM (`{encoder_model:'fp32',
  decoder_model_merged:'q8'}` for Moonshine, `'q8'` for Whisper). If WebGPU load or the first inference throws,
  fall back to WASM automatically.
- Decode one stored segment at a time on the main thread:
  `new OfflineAudioContext(1, 1, 16000).decodeAudioData(seg.data.slice(0))` gives 16 kHz mono PCM. Split with
  an energy gate into pieces of at most 20 s for Moonshine and 28 s for Whisper, cutting at the quietest
  recent frame, skipping silence. Transfer each Float32Array to the worker, one inference at a time.
- Item times come from the piece boundaries, mapped with `wallAt`.
- Progress: model download progress (`phase:'model'`) then per-segment progress with an ETA in `message`.
- Hold a screen wake lock during a device job.

## Notes module: `www/js/notes/index.js`

```js
export const NOTES_BACKENDS     // [{ id:'anthropic'|'gemini'|'openai'|'groq'|'custom', label, defaultModel, models:[{id,label}], keySetting }]
export function resolveBackend()   // applies settings.notesBackend: 'auto' picks the first backend that has a key in the order
                                   // anthropic, gemini, openai, groq, custom; returns { id, model } or { id:'basic' }
export async function generateNotes(recId, { kind, backend, model, onProgress, signal } = {})
      // kind defaults to the recording's kind. Stores with putNotes, updates Recording.notes, emits bus 'notes-changed'.
      // Returns StructuredNotes. With backend 'basic' (or no key) it returns basicNotes().
export async function basicNotes(recId, kind)      // deterministic, no AI: see below
export function findScriptureRefs(text)            // pure: [{ ref, index }] e.g. "Hebrews chapter six verse nineteen" -> "Hebrews 6:19"
```

Both entry points drop paragraphs marked `aside` when `kind` is `'sermon'` and `settings.mainVoiceOnly` is on.
That is for a sermon recorded from the congregation, where the people nearby are on the recording too: their
remarks must not become main points. If every paragraph is an aside the whole transcript is used instead, since
empty notes are worse than notes with an aside in them. Nothing else filters: the transcript keeps every word,
the export keeps every word, and the screen shows asides in grey rather than hiding them. The sermon prompt
separately tells the AI that nearby remarks are not part of the sermon, while words spoken into the building's
sound system are.

```js
export async function testNotesKey(backend)
```

- The transcript is immutable. The model never rewrites it. Send numbered paragraphs
  (`[P0042 | 10:31 AM] text`) and ask for JSON only, matching StructuredNotes (minus generated_by/backend/model).
- After the model answers: validate every paragraph id exists; make `topics` cover every paragraph in order
  with no gaps or overlaps (repair if needed); drop any quote whose text is not an exact substring of its
  paragraph; drop scripture refs whose paragraph does not exist; cap list lengths.
- Long recordings: up to about 45,000 words in one request. Beyond that, map over blocks of about 9,000 words
  (cut at the longest pauses, 3 in parallel, each told the previous block's last topic title), then one reduce
  request over the block results for the overall title, summary and merged lists. Topics are concatenated.
- Anthropic: POST `https://api.anthropic.com/v1/messages` with headers `x-api-key`, `anthropic-version: 2023-06-01`,
  `content-type: application/json`, `anthropic-dangerous-direct-browser-access: true`. Default model
  `claude-opus-5-6`; also offer `claude-sonnet-5-6` and `claude-haiku-5-5`. Do not send `temperature`. Ask for
  JSON in the prompt and parse defensively (strip code fences, find the outermost braces); retry once on a parse
  failure. Load the `claude-api` skill before writing this adapter and follow it where it differs from this line.
- Gemini: `generateContent` with `responseMimeType: 'application/json'`, key in `x-goog-api-key`. Default
  `gemini-3.5-flash`.
- OpenAI-compatible (`openai`, `groq`, `custom`): POST `<base>/chat/completions` with
  `response_format: {type:'json_object'}`. Defaults: openai `gpt-5.5`, groq `llama-3.3-70b-versatile`.
- `basicNotes`: no AI. Title = recording title; summary ''; topics = one section per ~10 minutes or per long
  gap (over 3 minutes), titled by clock time ("10:30 AM to 10:41 AM"); key_points/decisions/action_items empty;
  for kind 'sermon', `sermon.scripture_refs` from `findScriptureRefs` (all 66 books, common abbreviations, spoken
  forms like "chapter six verse nineteen", ranges like 3:16-18), main_points and quotes empty.

## Export module: `www/js/export/index.js`

```js
export async function buildDocModel(recId, { includeNotes = true, includeTranscript = true, timestamps } = {})
   // DocModel = { title, meta: [string], blocks: [ {type:'h1'|'h2'|'h3', text} | {type:'p', text, time /* string or '' */, speaker, aside}
   //            | {type:'ul'|'ol', items:[string]} | {type:'gap', text} ] }
   // Order: title, meta line (date, duration, kind), Summary, then for meetings: Key points, Decisions, Action items;
   // for sermons: Scripture references, Main points, Notable quotes; then "Transcript" with a topic heading (h3)
   // before each topic's paragraphs, and a gap line wherever the recording was interrupted.
   // Works with no notes (transcript only) and with no transcript (notes only).
export async function exportFile(recId, format /* 'docx'|'pdf'|'md'|'txt' */, opts)   // { blob, filename }
export async function exportAudio(recId, { onProgress } = {})   // { blob, filename }: one playable file. Single segment: the file itself.
   // Several segments: remux without re-encoding using vendor/mediabunny (WebM for Opus, MP4 for AAC); if that fails,
   // a .zip of the segment files (vendor/fflate) named part-001_<clock>.<ext>.
export async function saveBlob(blob, filename)   // In the phone apps: @capacitor/filesystem writes the file into the
                                                 // CACHE folder under exports/, 3 MB of base64 at a time, then @capacitor/share
                                                 // offers it. Both are reached through globalThis.Capacitor.Plugins, never a bare
                                                 // import. Otherwise showSaveFilePicker on desktop Chromium; navigator.share({files})
                                                 // in phone browsers when canShare; else an <a download> object URL.
                                                 // Resolves 'saved'|'shared'|'cancelled'.
export async function copyFormatted(recId, opts)  // ClipboardItem with text/html and text/plain; throws UserError if unsupported
export function googleDocsAvailable()             // true when settings.googleClientId is set, online, and not isNative()
export async function exportToGoogleDocs(recId, opts)   // { url }. Must be called from a click handler.
```

- docx: `vendor/docx/docx.iife.js` defines a global `docx` (load it with a dynamically inserted `<script src>`
  on first use). Real Heading 1 to 3 styles, bullets, numbered lists, "Page X of Y" footer, Calibri 11.
- pdf: `vendor/pdfmake/pdfmake.min.js` + `vendor/pdfmake/Helvetica.js`, loaded on first use, standard
  Helvetica font (no Roboto file), selectable text, page numbers, deny-all URL access policy.
- md and txt: hand-written serialisers.
- Google Docs: Google Identity Services token flow. Load `https://accounts.google.com/gsi/client` on first use,
  `google.accounts.oauth2.initTokenClient({ client_id, scope: 'https://www.googleapis.com/auth/drive.file', callback, error_callback })`,
  `requestAccessToken()` inside the click. Then POST
  `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink`, `multipart/related`:
  part 1 JSON `{ name, mimeType: 'application/vnd.google-apps.document' }`, part 2 the .docx bytes. Token kept in
  memory only. Over about 900,000 characters: split into several documents.

## UI module: `www/index.html`, `www/js/app.js`, `www/js/ui/*`, `www/css/app.css`, PWA files

Views (hash routes `#/`, `#/library`, `#/recording/<id>`, `#/settings`, `#/help`):

1. Record (home): type picker (Meeting, Sermon, Other), optional title, mode switch (Session / All day), one large
   Record button. While recording: big elapsed timer, live level meter, "kept audio" and size so far, Pause and
   Stop, a "screen stays on" note on phones, and a Dim screen button (a full-screen black overlay with a small
   clock and elapsed time; tap twice to exit) for pocket or lectern use. Interruptions show a loud banner with
   the reason and a Resume button.
2. Library: recordings newest first with date, duration, size, and state chips (Transcribed, Notes ready).
   Storage used and free. Delete with a confirm dialog built into the page (no `confirm()`).
3. Recording detail: audio player (plays segment after segment from object URLs), rename, change type;
   Transcribe panel (engine choice Cloud / On this device, cost or time estimate from `estimateJob`, progress,
   cancel, resume); Notes panel (Generate notes, shows which AI will be used or "Basic formatting, no AI");
   tabs Notes / Transcript; Export menu: Word, PDF, Markdown, Text, Copy formatted, Google Docs (only when
   `googleDocsAvailable()`, otherwise a short "Open in Google Docs" hint that downloads the Word file), Audio.
4. Settings: recording quality (Smallest 8 kbps / Balanced 12 kbps / Clearer 24 kbps, with MB per hour), skip
   silence, keep screen on; transcription provider + key + Test button + link to get a key; on-device model;
   names glossary; notes AI + key; Google client id; "Keep keys only until I close the app"; Forget all keys;
   storage info.
5. Help: how to install on iPhone, Android, Mac, Windows; what stops a recording on a phone; how to get a key
   (three steps); privacy (audio stays on the device unless the user picks cloud transcription or AI notes, and
   then it goes only to the provider they chose); recording consent reminder (tell people they are being recorded).

First run: a three-step welcome (what it does, pick how to transcribe, install tip). Nothing blocks recording:
a person must be able to open the app and record within two taps with no key and no setup.

Design: calm, premium, editorial. Works at 360 px wide and on a laptop. Light and dark via
`prefers-color-scheme`. System font stack (no web fonts). Large touch targets (44 px minimum). Visible focus
states, labelled controls, `aria-live` for recording status. One accent colour. No emoji.

PWA: `manifest.webmanifest` (name Longhand, standalone, icons 192/512/maskable as PNG in `www/icons/`, generate
them with a script using Playwright or write SVG and rasterise), `sw.js` (cache-first app shell with a versioned
cache, never `skipWaiting` while a recording is active, does not cache model downloads or API calls, skipped
when `isNative()`), install button via `beforeinstallprompt`, written steps for iOS.

index.html carries this CSP (adjust only if a module truly needs it and say so in your report):

```
default-src 'self'; script-src 'self' 'wasm-unsafe-eval' https://accounts.google.com; style-src 'self' 'unsafe-inline';
img-src 'self' data: blob:; media-src 'self' blob:; worker-src 'self' blob:; frame-src https://accounts.google.com;
connect-src 'self' blob: data: https://api.groq.com https://api.openai.com https://generativelanguage.googleapis.com
  https://api.elevenlabs.io https://api.anthropic.com https://huggingface.co https://*.huggingface.co https://*.hf.co
  https://cdn-lfs.huggingface.co https://www.googleapis.com https://accounts.google.com https://oauth2.googleapis.com *;
```

(`connect-src` ends with `*` only because of the user-configurable custom endpoint. Keep it.)

## Native module

Capacitor 8.7.2 (NOT 9: its CLI needs Node 24). `capacitor.config.json` with `webDir: "www"`, app name Longhand,
app id `app.longhand.recorder`. `npx cap add ios`, `npx cap add android`, `npx cap sync` all work on this Linux
machine. Local plugin `plugins/recorder-bridge` (JS name `RecorderBridge`):

```
start({ bitrate, segmentSeconds, skipSilence }) -> { startedAt }
pause(), resume(), stop() -> { }
getStatus() -> { state, elapsedMs }
listSegments() -> { segments: [{ uri, startWall, endWall, audioMs, bytes, mime }] }   // finished files not yet collected
deleteSegment({ uri })
events: 'segmentClosed' { uri, startWall, endWall, audioMs, bytes, mime }, 'interrupted' { reason }, 'resumed' {}, 'level' { rms }
```

Both platforms capture PCM and encode it themselves, rather than using the one-object recording APIs, because
those release the microphone when they stop writing and then nothing is left to hear speech return. iOS:
`AVAudioEngine` tap into `AVAudioConverter` (`PcmAacEncoder`), AAC-LC mono 16 kHz ADTS `.aac` files in
Application Support/Recordings, AVAudioSession handling (interruption, route change, media services reset),
`UIBackgroundModes: audio`, `NSMicrophoneUsageDescription`. Android: foreground service of type `microphone`,
`AudioRecord` into `MediaCodec` (`PcmAacRecorder`), same AAC ADTS files into `getFilesDir()`, notification,
permissions. With `skipSilence` the encoder is fed only while someone is speaking: a quiet stretch longer than
three seconds ends the open file, and the next file begins when speech returns, with 400 ms of pre-roll so no
word starts clipped. A skipped stretch therefore reaches the web layer as a gap between two segments, where the
browser would show it as a second entry in one segment's timeline. Either way `audioMs` is the audio in the
file, never its wall-clock span. The JS side
(`www/js/recorder/native-recorder.js`, owned by the Recorder module but written by the Native module builder)
fetches each closed file with `fetch(Capacitor.convertFileSrc(uri))`, stores it with `putSegment`, then calls
`deleteSegment`. GitHub Actions: simulator compile check on macOS, TestFlight lane with fastlane, Android APK build.
`docs/native.md`: what the owner must do, step by step, in plain English.

## Vendored libraries (already in `www/vendor/`)

```
vendor/transformers/transformers.min.js        ES module, @huggingface/transformers 4.4.0
vendor/ort/ort-wasm-simd-threaded{,.asyncify,.jsep}.{mjs,wasm}   onnxruntime-web 1.31.1
vendor/docx/docx.iife.js                        global `docx` (9.24.0)
vendor/pdfmake/pdfmake.min.js, Helvetica.js, Times.js            pdfmake 0.3.16
vendor/mediabunny/mediabunny.min.mjs            ES module, 1.66.8 (read node_modules/mediabunny for the API)
vendor/fflate/fflate.js                         ES module
```

## Testing

- Chromium and Playwright are preinstalled: `import { chromium } from 'playwright'` works from any directory.
  Do NOT run `playwright install` or add playwright to package.json.
- `scripts/serve.mjs` exports `startServer(port)` which serves `www/`.
- Fake microphone: launch with `--use-fake-device-for-media-stream --use-fake-ui-for-media-stream
  --use-file-for-fake-audio-capture=<abs path to wav>`. Fixtures in `tests/fixtures/`: `meeting.wav` (44 s),
  `sermon.wav` (45.6 s), `gaps.wav` (meeting, 20 s of silence, sermon; 109.6 s) with `meeting.txt` and
  `sermon.txt` holding the spoken words. Chromium loops the file. The `.wav` files are committed; they are
  synthesised speech, rebuilt by `node scripts/make-fixtures.mjs` (needs espeak-ng). Their timings are
  load-bearing: `recorder.spec.mjs` and `e2e.spec.mjs` both assert against the clock of `gaps.wav`, so read
  the comments at the top of that script before changing the pauses or the silence.
- This machine cannot reach api.groq.com, api.openai.com, huggingface.co and similar hosts. Test cloud and AI
  paths by intercepting requests with `page.route(...)` and returning realistic mock responses. Say clearly in
  your report which paths were tested only against mocks.
- Each module writes `tests/<module>.spec.mjs`, a plain Node script that exits non-zero on failure and prints
  one line per check (`ok - ...` / `FAIL - ...`). Use a small test page or `page.evaluate` with dynamic
  `import('/js/<module>/index.js')`. Your tests must pass before you report.
- ffmpeg and ffprobe are installed for checking audio files.
