// User settings, persisted in IndexedDB (kv store). API keys are settings too, kept only on this device.
import { kvGet, kvSet, kvDelete } from './db.js';
import { bus } from './events.js';

export const DEFAULTS = {
  // recording
  bitrate: 12000,              // bits per second; 12000 is about 5 MB per hour
  segmentMinutes: 5,           // each segment is a standalone audio file
  skipSilence: 'allday',       // 'always' | 'allday' (only in all-day mode) | 'never'
  keepScreenOn: true,
  // transcription
  sttEngine: 'cloud',          // 'cloud' | 'device'  (default choice shown in the UI)
  cloudProvider: 'groq',       // 'groq' | 'openai' | 'gemini' | 'elevenlabs' | 'custom'
  cloudModel: '',              // '' = provider default
  customBaseUrl: '',           // for provider 'custom' (OpenAI-compatible endpoint)
  deviceModel: 'auto',         // 'auto' | 'moonshine-tiny' | 'moonshine-base' | 'whisper-base.en'
  glossary: '',                // names and unusual words, comma separated, to help recognition
  mainVoiceOnly: false,        // sermons: keep only the main voice in the notes (needs a service that labels speakers)
  // notes (LLM structuring)
  notesBackend: 'auto',        // 'auto' | 'anthropic' | 'gemini' | 'openai' | 'groq' | 'custom' | 'basic'
  notesModel: '',              // '' = backend default
  // export
  googleClientId: '',          // OAuth client id for direct Google Docs export; '' hides the button
  includeTimestamps: true,
  // keys, stored on this device only
  key_groq: '', key_openai: '', key_gemini: '', key_elevenlabs: '', key_anthropic: '', key_custom: '',
  keysSessionOnly: false,      // true = keys live in memory only and vanish when the app closes
};

const cache = new Map();
const sessionKeys = new Map();
let loaded = false;

export async function loadSettings() {
  for (const k of Object.keys(DEFAULTS)) {
    const v = await kvGet('setting:' + k);
    cache.set(k, v === undefined ? DEFAULTS[k] : v);
  }
  loaded = true;
  return getAllSettings();
}

export function getSetting(key) {
  if (!loaded) console.warn('[settings] getSetting before loadSettings()', key);
  if (key.startsWith('key_') && sessionKeys.has(key)) return sessionKeys.get(key);
  return cache.has(key) ? cache.get(key) : DEFAULTS[key];
}

export function getAllSettings() {
  const o = {};
  for (const k of Object.keys(DEFAULTS)) o[k] = getSetting(k);
  return o;
}

export async function setSetting(key, value) {
  if (!(key in DEFAULTS)) throw new Error('Unknown setting: ' + key);
  if (key.startsWith('key_') && getSetting('keysSessionOnly')) {
    sessionKeys.set(key, value);
    await kvDelete('setting:' + key);
    cache.set(key, '');
  } else {
    // A key saved to storage replaces any copy still held in memory, which getSetting would otherwise prefer.
    if (key.startsWith('key_')) sessionKeys.delete(key);
    cache.set(key, value);
    await kvSet('setting:' + key, value);
  }
  if (key === 'keysSessionOnly' && value === false) {
    // Switched back off: the keys held in memory go back to storage, so they are still there after a restart
    // and later changes to them (replace, remove) take effect.
    for (const [k, v] of sessionKeys) { cache.set(k, v); await kvSet('setting:' + k, v); }
    sessionKeys.clear();
  }
  if (key === 'keysSessionOnly' && value === true) {
    // move stored keys into memory and wipe them from disk
    for (const k of Object.keys(DEFAULTS)) if (k.startsWith('key_')) {
      const cur = cache.get(k);
      if (cur) sessionKeys.set(k, cur);
      cache.set(k, '');
      await kvDelete('setting:' + k);
    }
  }
  bus.emit('settings-changed', { key });
}

export async function forgetAllKeys() {
  for (const k of Object.keys(DEFAULTS)) if (k.startsWith('key_')) {
    sessionKeys.delete(k); cache.set(k, ''); await kvDelete('setting:' + k);
  }
  bus.emit('settings-changed', { key: 'keys' });
}

export const hasKey = (provider) => !!getSetting('key_' + provider);
