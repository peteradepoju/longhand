// First-run welcome: three short steps. It can be skipped at any point, and it never asks for a key or
// any setup before the first recording.
import { kvSet } from '../core/db.js';
import { getSetting, setSetting } from '../core/settings.js';
import { isIOS, isAndroid, isPhone, isNative, isStandalone } from '../core/platform.js';
import { h, clear, append, button, choiceGroup, openDialog } from './dom.js';
import { brandMark } from './icons.js';
import { canInstall, promptInstall } from './pwa.js';

// Two different things get called "installed" on a phone: the web version added to the home screen, and the
// separate Longhand phone app. Only the phone app records with the screen locked, so the words here never
// call the web version "the app" and never promise that adding it to the home screen changes that.
function installTip() {
  if (isNative()) return ['Longhand keeps recording when you lock the phone or use other apps.', 'Swiping Longhand away in the app switcher stops the recording. What was recorded is kept.'];
  if (isStandalone() && isPhone()) return ['Longhand is on your home screen and opens with or without a connection. It is still the web version: recording pauses when the phone locks or you switch apps, so keep it open while it records.', 'The separate Longhand phone app keeps recording with the screen locked. Help explains how to get it.'];
  if (isStandalone()) return ['Longhand is installed on this device, so it opens like any other app, with or without a connection.', 'Keep the laptop awake while recording. A closed lid stops it.'];
  if (isIOS()) return ['This web version records only while it is open on screen. Recording pauses when the phone locks or you switch apps, and adding Longhand to the home screen does not change that.', 'The separate Longhand iPhone app keeps recording with the screen locked. Help explains how to get it.'];
  if (isAndroid()) return ['This web version records only while it is open on screen. Recording pauses when the phone locks or you switch apps, and installing it from the Chrome menu does not change that.', 'The separate Longhand Android app keeps recording with the screen locked. Help explains how to get it.'];
  return ['Install Longhand from the address bar of Chrome or Edge, or from the File menu in Safari. It then opens in its own window, even with no connection.', 'Keep the laptop awake while recording. A closed lid stops it.'];
}

export function showWelcome() {
  let step = 0;
  let engine = getSetting('sttEngine') || 'cloud';
  const done = () => kvSet('ui:welcomed', Date.now()).catch(() => {});

  return openDialog((close) => {
    const body = h('div', { class: 'welcome-body' });
    const dots = h('div', { class: 'welcome-dots', 'aria-hidden': 'true' });
    const actions = h('div', { class: 'dialog-actions' });
    const finish = () => { done(); close(); };

    const screens = [
      () => [
        h('div', { class: 'welcome-mark' }, brandMark(44)),
        h('h2', { class: 'dialog-title', id: 'welcome-title', text: 'Welcome to Longhand' }),
        h('p', { text: 'Record a meeting, a sermon or a whole day in a very small file. Then turn it into a clear transcript with notes you can share.' }),
        h('p', { class: 'hint', text: 'Everything is kept on this device. You can start recording straight away.' }),
      ],
      () => [
        h('h2', { class: 'dialog-title', id: 'welcome-title', text: 'How would you like transcripts made?' }),
        choiceGroup({
          legend: 'How to transcribe', hideLegend: true, name: 'welcome-engine', value: engine,
          options: [
            { value: 'cloud', label: 'With a cloud service', detail: 'Most accurate, about 4 cents per hour. Needs a key, which you can add later.' },
            { value: 'device', label: 'On this device', detail: 'Free and private. Slower, and the first run downloads a model (about 60 to 150 MB).' },
          ],
          onchange: (v) => { engine = v; setSetting('sttEngine', v).catch(() => {}); },
        }),
        h('p', { class: 'hint', text: 'You choose again for each recording, so this is only a starting point.' }),
      ],
      () => [
        h('h2', { class: 'dialog-title', id: 'welcome-title', text: 'One tip before you start' }),
        installTip().map((t) => h('p', { text: t })),
        canInstall() ? button('Install Longhand', { onclick: () => promptInstall() }) : null,
        h('p', { class: 'hint', text: 'Tell people when you are recording them.' }),
      ],
    ];

    const paint = () => {
      append(clear(body), screens[step]());
      append(clear(dots), screens.map((_, i) => h('span', { class: i === step ? 'dot is-on' : 'dot' })));
      const last = step === screens.length - 1;
      append(clear(actions), [
        last ? (step > 0 ? button('Back', { kind: 'quiet', onclick: () => { step--; paint(); } }) : null)
          : button('Skip', { kind: 'quiet', id: 'welcome-skip', onclick: finish }),
        button(last ? 'Start recording' : 'Next', { kind: 'primary', id: 'welcome-next', autofocus: true, onclick: () => { if (last) finish(); else { step++; paint(); } } }),
      ]);
      actions.querySelector('#welcome-next')?.focus();
    };
    paint();
    return [body, dots, actions];
  // Escape or a tap outside also counts as "seen": the welcome should never come back uninvited.
  }, { className: 'dialog-welcome', label: 'Welcome to Longhand' }).then(done);
}
