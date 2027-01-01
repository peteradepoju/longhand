// Help: installing, what stops a recording, getting a key, privacy, consent. Plain words, short steps.
import { isIOS, isAndroid, isPhone, isNative, isStandalone } from '../core/platform.js';
import { h, button, externalLink, toast } from './dom.js';
import { pwa, canInstall, promptInstall } from './pwa.js';

const steps = (...items) => h('ol', { class: 'steps' }, items.map((i) => h('li', null, i)));
const topic = (id, title, ...children) => h('section', { class: 'card help-topic', id: `help-${id}`, 'aria-labelledby': `help-${id}-title` },
  h('h2', { class: 'card-title', id: `help-${id}-title`, text: title }), children);
const sub = (title, ...children) => h('div', { class: 'subsection' }, h('h3', { class: 'sub-title', text: title }), children);
const p = (...children) => h('p', null, children);

function installTopic() {
  const installBtn = button('Install Longhand', { kind: 'primary', id: 'install-btn', hidden: !canInstall(), onclick: async () => {
    if (await promptInstall()) toast('Longhand is installed. Look for it with your other apps.', 'success');
  } });
  const off = pwa.on('install-available', () => { installBtn.hidden = !canInstall(); });

  const iphone = sub('iPhone and iPad',
    p('The Longhand iPhone app, from TestFlight or the App Store, is the one that keeps recording with the screen locked. Ask whoever gave you Longhand for the invitation link.'),
    p('To put this web version on the home screen in the meantime:'),
    steps('Open this page in Safari.', 'Tap the Share button (the square with an arrow).', 'Choose Add to Home Screen, then Add.'),
    p('The web version records only while it is open on screen, even when opened from the home screen.'));
  const android = sub('Android',
    p('The Longhand Android app keeps recording with the screen locked and shows a notification while it records. Ask whoever gave you Longhand for the install file or link.'),
    p('To put this web version on the home screen in the meantime:'),
    steps('Open this page in Chrome.', 'Tap the menu (three dots), then Add to Home screen or Install app.', 'Tap Install.'),
    p('The web version records only while it is open on screen, even after Chrome has installed it.'));
  const mac = sub('Mac',
    steps('In Chrome or Edge: click the install icon at the right end of the address bar, then Install.', 'In Safari: open the File menu and choose Add to Dock.'),
    p('Longhand then opens in its own window and keeps recording while you use other apps. Keep the lid open: a sleeping laptop cannot record.'));
  const windows = sub('Windows',
    steps('Open this page in Edge or Chrome.', 'Click the install icon at the right end of the address bar (or the menu, then Apps, then Install Longhand).', 'Click Install. Longhand appears in the Start menu.'),
    p('Keep the laptop awake while recording. Closing the lid stops it.'));

  // Show the device in hand first; the rest follow for people setting up a second device.
  const order = isIOS() ? [iphone, android, mac, windows] : isAndroid() ? [android, iphone, mac, windows] : [mac, windows, iphone, android];
  const status = isNative() ? 'You are using the Longhand phone app. It keeps recording with the screen locked.'
    : isStandalone() && isPhone() ? 'Longhand is on your home screen. This is the web version: it records only while it is open on screen.'
    : isStandalone() ? 'Longhand is installed on this device.' : 'Installing puts Longhand with your other apps and lets it open without a connection.';
  return { el: topic('install', 'Install Longhand', p(status), installBtn, order), off };
}

export function helpView(outlet) {
  const install = installTopic();
  outlet.appendChild(h('section', { class: 'view view-help' },
    h('h1', { class: 'page-title', text: 'Help' }),
    h('p', { class: 'page-sub', text: 'Short answers to the things people ask first.' }),

    install.el,

    topic('stops', 'What stops a recording on a phone',
      sub('In the web version (a phone browser, or Longhand added to the home screen)',
        h('ul', { class: 'bullets' },
          h('li', null, 'Locking the phone, or letting the screen turn off.'),
          h('li', null, 'Switching to another app or another tab.'),
          h('li', null, 'A phone call.')),
        p('Recording pauses, and Longhand marks the gap in the transcript. It picks up again when you come back, or shows a Resume button. Use Dim screen to keep the phone dark while it records.')),
      sub('In the Longhand iPhone or Android app',
        h('ul', { class: 'bullets' },
          h('li', null, 'Locking the phone does not stop it.'),
          h('li', null, 'A phone call pauses it. It carries on afterwards, or when you open Longhand again.'),
          h('li', null, 'Swiping Longhand away in the app switcher stops it. What was recorded is kept and shows up the next time you open the app.'),
          h('li', null, 'On some Android phones, battery saving closes apps in the background. In the phone settings, set battery use for Longhand to Unrestricted.'))),
      sub('On a laptop',
        p('Recording continues while you use other windows. It stops if the laptop sleeps, the lid closes, or the tab is closed. Whatever was captured up to that moment is saved.'))),

    topic('key', 'How to get a key for cloud transcription',
      p('A key is a long password that lets Longhand use a transcription service on your own account. You pay the service directly: about 4 cents for an hour of audio with Groq, the least expensive of the services Longhand supports.'),
      steps(
        h('span', null, 'Create a free account at ', externalLink('console.groq.com', 'https://console.groq.com/keys'), '.'),
        'Choose API Keys, then Create API Key. Copy the key it shows. It is shown only once.',
        h('span', null, 'Paste it in ', h('a', { class: 'link', href: '#/settings' }, 'Settings'), ' under Transcription, and press Test.')),
      p('The same three steps work for the other services listed in Settings. For notes written by AI, a Claude key from ', externalLink('platform.claude.com', 'https://platform.claude.com/settings/keys'), ' gives the best results.'),
      p('No key is needed to record, or to transcribe on this device.')),

    topic('gdocs', 'Sending a transcript to Google Docs',
      p('Export has an Open in Google Docs item that downloads a Word file. In Google Drive, choose New, then File upload, and open the file. Google Docs keeps the headings and lists.'),
      p('For a direct Google Docs button, add a Google client ID in Settings, under Export. It is free, and it is set up once by whoever looks after Longhand for you:'),
      steps(
        h('span', null, 'Sign in at ', externalLink('console.cloud.google.com', 'https://console.cloud.google.com/apis/credentials'), ' and create a project.'),
        'Under APIs and Services, open Library and enable the Google Drive API. Longhand uses it to create the document, and can only see files it created.',
        'Set up the OAuth consent screen, and add yourself as a test user.',
        'Under Credentials, choose Create Credentials, then OAuth client ID, with the type Web application.',
        'Under Authorized JavaScript origins, add the address you open Longhand at.',
        'Copy the client ID, which ends with .apps.googleusercontent.com, and paste it in Settings.')),

    topic('privacy', 'Privacy',
      h('ul', { class: 'bullets' },
        h('li', null, 'Recordings, transcripts and notes are stored on this device only. There is no Longhand account and no Longhand server.'),
        h('li', null, 'If you choose cloud transcription, the audio of that recording is sent to the service you chose, and nowhere else.'),
        h('li', null, 'If you choose AI notes, the transcript text is sent to the AI service you chose, and nowhere else.'),
        h('li', null, 'Transcribing on this device and Basic notes send nothing anywhere.'),
        h('li', null, 'Keys stay on this device. You can remove them at any time in Settings.'),
        h('li', null, 'Deleting a recording in the Library removes its audio, transcript and notes from this device.'))),

    topic('consent', 'Tell people they are being recorded',
      p('Before you press Record, tell everyone in the room or on the call that you are recording, and why. In many places the law requires their agreement, and it is the right thing to do everywhere. For a sermon or a public talk, check with the speaker or the organiser first.'))));

  return install.off;
}
