// One table for every AI service that can write notes, so model names and endpoints are easy to update.
// Model ids are exact strings from each provider. Do not add date suffixes.

export const NOTES_BACKENDS = [
  {
    id: 'anthropic',
    label: 'Claude (Anthropic)',
    defaultModel: 'claude-opus-5-6',
    models: [
      { id: 'claude-opus-5-6', label: 'Claude Opus 5.6 (best notes)' },
      { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6 (faster, lower cost)' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 (fastest, lowest cost)' },
    ],
    keySetting: 'key_anthropic',
    keyHelpUrl: 'https://platform.claude.com/settings/keys',
  },
  {
    id: 'gemini',
    label: 'Gemini (Google)',
    defaultModel: 'gemini-3.5-flash',
    models: [
      { id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash' },
      { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite (lowest cost)' },
    ],
    keySetting: 'key_gemini',
    keyHelpUrl: 'https://aistudio.google.com/apikey',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    defaultModel: 'gpt-5.5',
    models: [{ id: 'gpt-5.5', label: 'GPT-5.5' }],
    keySetting: 'key_openai',
    keyHelpUrl: 'https://platform.openai.com/api-keys',
    baseUrl: 'https://api.openai.com/v1',
  },
  {
    id: 'groq',
    label: 'Groq',
    defaultModel: 'llama-3.3-70b-versatile',
    models: [{ id: 'llama-3.3-70b-versatile', label: 'Llama 3.3 70B' }],
    keySetting: 'key_groq',
    keyHelpUrl: 'https://console.groq.com/keys',
    baseUrl: 'https://api.groq.com/openai/v1',
    // Groq accounts have small tokens-per-minute allowances, so send small pieces one at a time.
    limits: { singleWords: 6000, blockWords: 4500, parallel: 1 },
  },
  {
    id: 'custom',
    label: 'Custom (OpenAI-compatible)',
    defaultModel: '',           // the model name comes from settings.notesModel
    models: [],
    keySetting: 'key_custom',
    keyHelpUrl: '',
  },
];

// Up to about 45,000 words go in one request. Longer transcripts are read in blocks of about 9,000 words,
// three at a time, and then combined.
export const DEFAULT_LIMITS = { singleWords: 45000, blockWords: 9000, parallel: 3 };

export const backendById = (id) => NOTES_BACKENDS.find((b) => b.id === id) || null;
export const limitsFor = (id) => ({ ...DEFAULT_LIMITS, ...(backendById(id)?.limits || {}) });

// Anthropic request settings (see the claude-api guidance this adapter follows).
export const ANTHROPIC = {
  messagesUrl: 'https://api.anthropic.com/v1/messages',
  modelsUrl: 'https://api.anthropic.com/v1/models',
  version: '2026-10-21',
  // Long transcripts take a while to read, so the answer is streamed; that keeps the connection alive.
  maxTokens: 64000,
  // Opus 5.6 and Sonnet 5.6 default to medium; it is set explicitly so a model change does not change behaviour.
  effort: 'medium',
  // If a safety filter declines a request, the API can re-run it on another Claude model in the same call.
  // Only these models accept the setting (Haiku 5.5 has no server-side fallback).
  fallbackBeta: 'server-side-fallback-2026-07-01',
  fallbackModels: ['claude-opus-5-6', 'claude-sonnet-5-6'],
};

export const GEMINI = { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/models' };
