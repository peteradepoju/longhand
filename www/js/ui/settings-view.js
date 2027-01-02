// Settings. Every control saves as soon as it changes (setSetting); there is no Save button to forget.
import { bus } from '../core/events.js';
import { storageInfo, requestPersist } from '../core/db.js';
import { getSetting, setSetting, forgetAllKeys } from '../core/settings.js';
import { isNative, isPhone } from '../core/platform.js';
import { CLOUD_PROVIDERS, DEVICE_MODELS, deviceSupport, testCloudKey } from '../stt/index.js';
import { NOTES_BACKENDS, resolveBackend, testNotesKey } from '../notes/index.js';
import { h, clear, append, button, field, select, toggle, choiceGroup, confirmDialog, toast, toastError } from './dom.js';
import { keyField } from './key-field.js';
import { storageWords } from './format.js';

const save = (key, value) => setSetting(key, value).catch((err) => toastError(err, 'That setting could not be saved. Reload the app and try again.'));

const section = (id, title, intro, ...children) => h('section', { class: 'card settings-section', id: `settings-${id}`, 'aria-labelledby': `settings-${id}-title` },
  h('h2', { class: 'card-title', id: `settings-${id}-title`, text: title }), intro ? h('p', { class: 'card-intro', text: intro }) : null, children);

const textInput = (key, attrs = {}) => {
  const el = h('input', { class: 'input', type: 'text', value: getSetting(key) || '', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', 'data-setting': key, ...attrs });
  el.addEventListener('change', () => save(key, el.value.trim()));
  return el;
};

// ---------- recording ----------

function recordingSection() {
  // The phone apps record AAC, which needs a little more room than the web recorder's Opus, and they
  // record with the screen locked, so two of the web options do not apply there.
  const native = isNative();
  const quality = native
    ? [
      { value: '8000', label: 'Smallest', detail: 'About 7 MB per hour.' },
      { value: '12000', label: 'Balanced', detail: 'About 7 MB per hour. Right for most rooms.' },
      { value: '24000', label: 'Clearer', detail: 'About 11 MB per hour. For a distant speaker or a noisy room.' },
    ]
    : [
      { value: '8000', label: 'Smallest', detail: '8 kbps, about 3.5 MB per hour. Fine for one voice close to the microphone.' },
      { value: '12000', label: 'Balanced', detail: '12 kbps, about 5 MB per hour. Right for most meetings and sermons.' },
      { value: '24000', label: 'Clearer', detail: '24 kbps, about 10 MB per hour. For a distant speaker or a noisy room.' },
    ];
  const current = String(getSetting('bitrate'));
  return section('recording', 'Recording', 'A full 20 hour day at Balanced is about 100 MB.',
    choiceGroup({ legend: 'Quality', name: 'bitrate', options: quality, value: quality.some((q) => q.value === current) ? current : '12000', onchange: (v) => save('bitrate', Number(v)) }),
    field('Skip long silences', select([
      { value: 'allday', label: 'Only in All day recordings' },
      { value: 'always', label: 'Always' },
      { value: 'never', label: 'Never' },
    ], getSetting('skipSilence'), (v) => save('skipSilence', v), { 'data-setting': 'skipSilence' }),
    'When nobody has spoken for 3 seconds, nothing is kept until someone speaks again. Ordinary pauses in speech are always kept.'),
    native ? null : toggle('Keep the screen on while recording', !!getSetting('keepScreenOn'), (v) => save('keepScreenOn', v),
      isPhone() ? 'A phone browser stops recording when the screen turns off, so leave this on.' : 'Stops the computer from dimming and sleeping in the middle of a recording.'));
}

// ---------- transcription ----------

function transcriptionSection(rerender) {
  const provider = CLOUD_PROVIDERS.find((p) => p.id === getSetting('cloudProvider')) || CLOUD_PROVIDERS[0];
  const model = getSetting('cloudModel');
  const deviceNote = h('p', { class: 'hint', text: '' });
  deviceSupport().then((s) => {
    const rec = DEVICE_MODELS.find((m) => m.id === s.recommendedModel);
    deviceNote.textContent = [rec ? `Automatic picks ${rec.label.replace(/\s*\(.*\)$/, '')} on this device.` : '', s.warning].filter(Boolean).join(' ');
  }).catch(() => {});

  const cloud = [
    field('Cloud service', select(CLOUD_PROVIDERS.map((p) => ({ value: p.id, label: p.label })), provider.id, async (v) => {
      // A model name belongs to one service, so it is cleared when the service changes.
      await save('cloudModel', '');
      await save('cloudProvider', v);
      rerender();
    }, { 'data-setting': 'cloudProvider' }), provider.note),
  ];
  if (provider.id === 'custom') {
    cloud.push(
      field('Service address', textInput('customBaseUrl', { placeholder: 'https://example.com/v1', inputmode: 'url' }), 'The web address of a service that works the same way as OpenAI. It usually ends in /v1. Whoever runs the service can tell you.'),
      field('Model name', textInput('cloudModel', { placeholder: provider.defaultModel }), 'Leave empty to use the usual name.'));
  } else if (provider.models.length > 1) {
    cloud.push(field('Model', select(provider.models.map((m) => ({ value: m.id, label: m.label })),
      provider.models.some((m) => m.id === model) ? model : provider.defaultModel, (v) => save('cloudModel', v), { 'data-setting': 'cloudModel' })));
  }
  cloud.push(keyField({
    settingKey: provider.keySetting, label: provider.id === 'custom' ? 'Key (if the service needs one)' : `${provider.label} key`,
    helpUrl: provider.keyHelpUrl, helpLabel: `Get a ${provider.label} key`, test: () => testCloudKey(provider.id),
  }).el);

  return section('transcription', 'Transcription', 'Each recording asks how to transcribe it. These are the starting choices.',
    choiceGroup({
      legend: 'Transcribe new recordings', name: 'sttEngine', value: getSetting('sttEngine'),
      options: [
        { value: 'cloud', label: 'With a cloud service', detail: 'Most accurate, about 4 cents per hour. Needs a key.' },
        { value: 'device', label: 'On this device', detail: 'Free and private. Slower, and the first run downloads a model (about 60 to 150 MB).' },
      ],
      onchange: (v) => save('sttEngine', v),
    }),
    h('div', { class: 'subsection' }, h('h3', { class: 'sub-title', text: 'Cloud service' }), cloud),
    h('div', { class: 'subsection' }, h('h3', { class: 'sub-title', text: 'On this device' }),
      field('Model', select([{ value: 'auto', label: 'Automatic (recommended)' },
        ...DEVICE_MODELS.map((m) => ({ value: m.id, label: `${m.label}, about ${m.sizeMb} MB` }))],
      getSetting('deviceModel'), (v) => save('deviceModel', v), { 'data-setting': 'deviceModel' }),
      'The model is downloaded once, the first time it is used, and then kept on this device.'),
      deviceNote),
    h('div', { class: 'subsection' }, h('h3', { class: 'sub-title', text: 'Names and unusual words' }),
      (() => {
        const area = h('textarea', { class: 'input', rows: '3', 'data-setting': 'glossary', placeholder: 'Pastor Adeyemi, Hebrews, Northfield', value: getSetting('glossary') || '' });
        area.addEventListener('change', () => save('glossary', area.value.trim()));
        return field('Glossary', area, 'Names of people, places and special terms, separated by commas. Cloud services use them to spell those words correctly.');
      })()),
    h('div', { class: 'subsection' }, h('h3', { class: 'sub-title', text: 'Sermons' }),
      toggle('Notes follow the preacher only', !!getSetting('mainVoiceOnly'), (v) => save('mainVoiceOnly', v),
        'For sermons recorded from the congregation. In each part of the recording, whoever speaks longest is '
        + 'taken to be the preacher, and the other voices nearby are left out of the notes. The transcript still '
        + 'keeps every word and shows those voices in grey. This needs a service that labels who is speaking, '
        + 'which is ElevenLabs; with any other choice it does nothing.',
        { 'data-setting': 'mainVoiceOnly' })));
}

// ---------- notes ----------

function notesSection(rerender) {
  const choice = getSetting('notesBackend') || 'auto';
  const resolved = resolveBackend();
  const backend = NOTES_BACKENDS.find((b) => b.id === (choice === 'auto' ? resolved.id : choice)) || null;
  const using = resolved.id === 'basic' ? 'Basic formatting, no AI' : NOTES_BACKENDS.find((b) => b.id === resolved.id)?.label;

  const parts = [
    field('Notes are written by', select([
      { value: 'auto', label: 'Automatic: the first service with a key' },
      ...NOTES_BACKENDS.map((b) => ({ value: b.id, label: b.label })),
      { value: 'basic', label: 'Basic formatting, no AI' },
    ], choice, async (v) => {
      await save('notesModel', '');                    // a model name belongs to one service
      await save('notesBackend', v);
      rerender();
    }, { 'data-setting': 'notesBackend' }),
    choice === 'auto' ? 'Automatic looks for a key in this order: Claude, Gemini, OpenAI, Groq, custom.' : ''),
    h('p', { class: 'now-using', id: 'notes-using', text: `Right now: ${using}.` }),
  ];

  // In Automatic with no key yet, offer the Claude key: it writes the best notes.
  const keyFor = backend || (choice === 'auto' ? NOTES_BACKENDS[0] : null);
  if (keyFor) {
    if (keyFor.id === 'custom') {
      parts.push(field('Service address', textInput('customBaseUrl', { placeholder: 'https://example.com/v1', inputmode: 'url' }), 'Shared with the custom transcription service.'),
        field('Model name', textInput('notesModel', { placeholder: 'The name your service expects' })));
    } else if (keyFor.models.length > 1) {
      const saved = getSetting('notesModel');
      parts.push(field('Model', select(keyFor.models.map((m) => ({ value: m.id, label: m.label })),
        keyFor.models.some((m) => m.id === saved) ? saved : keyFor.defaultModel, (v) => save('notesModel', v), { 'data-setting': 'notesModel' })));
    }
    parts.push(keyField({
      settingKey: keyFor.keySetting, label: `${keyFor.label} key`, helpUrl: keyFor.keyHelpUrl, helpLabel: 'Get a key',
      test: () => testNotesKey(keyFor.id),
      hint: '',
    }).el);
  }

  return section('notes', 'Notes', 'An AI service reads the finished transcript and writes a summary, key points and action items, or sermon notes. Without one, notes are a plainly formatted transcript.', parts);
}

// ---------- export, keys, storage ----------

function exportSection() {
  return section('export', 'Export',
    '',
    toggle('Show the time next to each paragraph', getSetting('includeTimestamps') !== false, (v) => save('includeTimestamps', v), 'Applies to Word, PDF, Markdown, Text and Google Docs.'),
    field('Google client ID', textInput('googleClientId', { placeholder: 'Ends with .apps.googleusercontent.com' }),
      'Optional. With it, Export can create a Google Doc directly. Without it, Export downloads a Word file that Google Docs opens. Help has the steps under Sending a transcript to Google Docs.'));
}

function keysSection(rerender) {
  return section('keys', 'Your keys', 'Keys are stored on this device only and are sent only to the service they belong to.',
    toggle('Keep keys only until I close the app', !!getSetting('keysSessionOnly'), async (v) => { await save('keysSessionOnly', v); },
      'For a shared computer. Keys are held in memory and you paste them again next time.'),
    h('div', { class: 'panel-actions' }, button('Forget all keys', { kind: 'danger', id: 'forget-keys', onclick: async () => {
      const ok = await confirmDialog({ title: 'Forget all keys?', body: 'Every saved key is removed from this device. Recordings, transcripts and notes are not touched.', confirmLabel: 'Forget keys', danger: true });
      if (!ok) return;
      try { await forgetAllKeys(); toast('All keys were removed from this device.', 'success'); rerender(); } catch (err) { toastError(err, 'The keys could not be removed. Reload the app and try again.'); }
    } })));
}

function storageSection() {
  const line = h('p', { class: 'card-intro', id: 'settings-storage-line', text: 'Checking storage' });
  const protect = h('p', { class: 'hint' });
  const paint = async () => {
    const info = await storageInfo();
    line.textContent = storageWords(info) || 'This browser does not say how much space is in use.';
    clear(protect);
    if (info.persisted === true) protect.textContent = 'This browser has agreed not to clear Longhand data to free up space.';
    else if (info.persisted === false) {
      append(protect, ['A browser may clear site data when the device runs low on space. ',
        h('button', { type: 'button', class: 'link-btn', onclick: async () => {
          const ok = await requestPersist();
          if (!ok) toast('The browser did not agree this time. Installing Longhand as an app usually makes it agree.', 'info');
          paint();
        } }, 'Ask the browser to protect recordings')]);
    }
  };
  paint();
  return section('storage', 'Storage', '', line, protect,
    h('p', { class: 'hint' }, 'To free space, delete recordings in the ', h('a', { class: 'link', href: '#/library' }, 'Library'), ' after exporting what you need.'));
}

export function settingsView(outlet) {
  const root = h('section', { class: 'view view-settings' });
  outlet.appendChild(root);

  const render = () => {
    const scroll = window.scrollY;
    append(clear(root), [
      h('h1', { class: 'page-title', text: 'Settings' }),
      h('p', { class: 'page-sub', text: 'Changes are saved as you make them.' }),
      recordingSection(), transcriptionSection(render), notesSection(render), exportSection(), keysSection(render), storageSection(),
      h('p', { class: 'hint center' }, 'Not sure what a key is or where to get one? ', h('a', { class: 'link', href: '#/help' }, 'Open Help'), '.'),
    ]);
    window.scrollTo(0, scroll);
  };
  render();

  // A key typed into one field can change what another part of the page should say (for example which AI
  // writes notes). Only the one line that depends on it is updated, so nobody loses their place or focus.
  const off = bus.on('settings-changed', ({ key }) => {
    if (!String(key).startsWith('key')) return;
    const using = root.querySelector('#notes-using');
    if (!using) return;
    const r = resolveBackend();
    using.textContent = `Right now: ${r.id === 'basic' ? 'Basic formatting, no AI' : NOTES_BACKENDS.find((b) => b.id === r.id)?.label}.`;
  });
  return off;
}
