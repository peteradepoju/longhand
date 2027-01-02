# Longhand

Longhand records long stretches of speech at a very small file size, turns the recording into text, and lays
that text out as a structured document. It is made for meetings and sermons, and for leaving a recorder
running through a whole day.

This page is for the owner. It covers what the app does, how to run it, how to put it online, how to install it
on each device, and what has and has not been checked.

## What it does

- **Records for a long time in a small file.** Audio is stored as Opus at 12 kbps by default, which is about
  5 MB per hour. A full 20 hour day is about 100 MB. Settings also offers a smaller and a clearer quality.
- **Two ways to record.** One session records from Record to Stop. All day keeps going and can leave out long
  silences, so an empty room costs nothing. The transcript still shows the real clock time of everything said.
- **Survives accidents.** Audio is written to the device every few seconds and closed off in five-minute
  parts. If the browser crashes or the laptop loses power, what was captured is recovered the next time the
  app opens, and a notice says so.
- **Two ways to transcribe, chosen for each recording.**
  - A cloud service, using your own key. Groq is the least expensive at about 4 cents per hour of audio.
    OpenAI, Google Gemini, ElevenLabs and a custom service are also supported.
  - On this device, free and private, with nothing sent anywhere. It is slower and less accurate than the
    cloud services.
- **Structured notes.** Topic headings, a summary, decisions and action items for meetings. For sermons: the
  main points, scripture references and notable quotes. Notes can be written by an AI service with your own
  key (Claude gives the best results) or by a simpler built-in method that needs no key and sends nothing.
- **Exports.** Word, PDF, Markdown, plain text, the audio as one file, a formatted copy for pasting, and
  Google Docs (by way of a Word file, or directly once a Google client ID is added in Settings).
- **Works without a connection** once it has been opened online one time. Recording, playback and exports all
  work offline. Cloud transcription and AI notes need a connection.

There is no Longhand account and no Longhand server. Recordings, transcripts, notes and keys stay on the device
they were made on. Each person who uses the app, clients included, adds their own keys in Settings or uses the
on-device options.

English is the only language the app has been set up and checked for.

## Run it on your own computer

You need Node.js 22 or newer.

```
npm install
npm run vendor
npm run serve
```

Then open http://localhost:8080/ in Chrome or Edge.

- `npm install` fetches the libraries the app is built on.
- `npm run vendor` copies the browser-ready parts of those libraries into `www/vendor`, so the app never
  loads code from another site.
- `npm run serve` starts a small local web server for the `www` folder. `npm run serve 9000` uses another port.
- `npm run icons` redraws the iPhone and Android app icons from `www/icons/icon.svg`. Only needed after
  changing the mark, and the result is committed.

## Put it online

The whole app is the `www` folder. It is a static site: any web host that serves files over HTTPS will do, and
nothing runs on the server. HTTPS is required, because browsers only allow microphone access and installation
on secure pages.

Before publishing, and again after any change to a file under `www`, run:

```
node scripts/build-sw.mjs
```

This refreshes the list of files the app keeps for offline use. Installed copies pick up a new version the next
time they are opened with a connection. An update never interrupts a recording in progress.

### Netlify Drop (no command line)

1. Open app.netlify.com/drop in a browser.
2. Drag the `www` folder onto the page.
3. Netlify gives the site an HTTPS address. Create a free account when asked, so the site is kept.
4. To publish a new version later, open the site in Netlify, choose Deploys, and drag the `www` folder again.

### GitHub Pages

The project must be a GitHub repository. A ready-made workflow, `.github/workflows/pages.yml`, publishes the
`www` folder every time the `main` branch changes.

1. In the repository on github.com, open Settings, then Pages. Under Build and deployment set Source to
   GitHub Actions. This is done once.
2. Push to `main`, or open the Actions tab, choose Publish web app, and press Run workflow.
3. After a few minutes the site is at `https://<account>.github.io/<repository>/`.

On a free GitHub plan, Pages only works for public repositories. Making the code public does not make any
recordings public. They never leave the devices they were recorded on.

### About the size of the folder

A published `www` is about 127 MB. Almost all of that is two things that people only download if they use
on-device transcription. Neither is in this repository, which keeps the repository small:

- `www/vendor` (77 MB): the speech engine and the Word, PDF and audio libraries. `npm run vendor` creates it
  from the installed packages, and every workflow runs that step before building or publishing.
- `www/models` (53 MB): a copy of the smallest speech model, Moonshine Tiny. The app works without it: the
  first person to transcribe on their device downloads the model from huggingface.co instead. Put the folder
  at `www/models/onnx-community/moonshine-tiny-ONNX/` if you would rather the model came from your own site
  and no client ever contacted huggingface.co. The two larger models in Settings always download from there.

The part every visitor downloads, the app itself, is about 4 MB.

## Install it on each device

Open the site's address on the device, then:

- **Windows laptop.** In Edge or Chrome, click the install icon at the right end of the address bar, then
  Install. Longhand appears in the Start menu. Keep the laptop awake while recording. Closing the lid stops it.
- **Mac laptop.** In Chrome or Edge, click the install icon at the right end of the address bar. In Safari,
  open the File menu and choose Add to Dock. Keep the lid open while recording.
- **Android phone.** In Chrome, open the menu (three dots), then Add to Home screen or Install app.
- **iPhone.** In Safari, tap Share, then Add to Home Screen.

The same steps are inside the app under Help.

**Phones have one important limit.** A web page on a phone stops recording when the screen locks or when you
switch to another app. That is a rule set by Apple and Google, not something the app can change. The web
version on a phone records only while it is open on screen (the Dim screen button keeps the screen dark while
it does). For recording with the phone locked, which is what all-day recording on a phone needs, there are
native iPhone and Android apps in this project. They are written but not yet built or tested on a phone.
`docs/native.md` explains what they give you, what they cost, and the steps to get them onto phones.

On a laptop the installed app keeps recording while you use other windows, for as long as the laptop stays
awake.

## Keys

- **Transcription.** In the app, Help has a three-step guide to getting a Groq key. Paste it in Settings and
  press Test.
- **AI notes.** A Claude key from platform.claude.com, pasted in Settings. Gemini, OpenAI and Groq keys also
  work.
- **Google Docs button.** Optional. A Google client ID from the Google Cloud console, pasted in Settings.

Keys are stored only on the device where they were typed. They are sent only to the service they belong to, and
are never included in an export.

## What has been checked

Everything below was checked automatically in Chromium (the engine inside Chrome and Edge) on a Linux computer,
with a sound file standing in for the microphone. Pictures of every screen from those runs, at phone size and
laptop size, are in `docs/screenshots`.

**Checked with the real app, start to finish**

- An all-day recording with silence skipping on. The kept audio came to 11.2 kbps, which is 4.9 MB per hour.
  A 20 second silence was left out, and every part of the recording plays back as valid audio.
- The transcript shows the right clock time for every paragraph, in the right order, with nothing placed inside
  the skipped silence.
- Sermon notes appear with a title, summary, scripture references, main points, a quote and topic headings.
- Word, PDF, Markdown, text and audio exports all download through the Export menu and open as valid files.
- Everything is still there after closing and reopening the app.
- Killing the browser in the middle of a recording: on the next start the recording was recovered with about
  one second lost, and a notice said what was saved.
- After one visit online, the app opens with no connection and makes a new recording.
- A 20 hour day at full size (240 five-minute parts, 112 MB): the recording opened in under a second, playback
  started from the tenth hour, and the whole day exported as one 114 MB audio file in about 16 seconds. That
  file plays at the start, the middle and the end.
- The app served from a sub-folder address, the way GitHub Pages serves a project site. It loaded, recorded,
  transcribed on the device without contacting any other site, and reopened with no connection. This was a
  one-off check and is not part of `npm test`.
- On-device transcription with the real Moonshine Tiny model, run in the browser: a clean 43 second test clip
  came out with 87 to 91 percent of its words right, and ran about 8 times faster than real time on a
  four-core computer without graphics acceleration. That is good enough to follow and search. It does get some
  phrases wrong, and the cloud services are clearly more accurate.

**Checked against stand-ins, not the real services**

No keys were available, so these were tested against imitations that answer in the same format as the real
service. The first real use is the real test.

- Cloud transcription (Groq, OpenAI, Gemini, ElevenLabs, custom) and the key Test buttons.
- AI notes (Claude, Gemini, OpenAI, Groq).
- Downloading a speech model from huggingface.co inside the app. The model files themselves are real.
- The direct Google Docs button.
- The phone side of the native apps (see `docs/native.md`).

**Not checked yet**

- A real microphone in a real room. Accuracy with a distant speaker, a noisy hall or several voices is unknown.
- A real recording that runs for 20 hours. The 20 hour checks used stored audio, not 20 hours of waiting.
- Safari, Firefox, Windows, macOS, a real Android phone and a real iPhone. Only Chromium on Linux was run.
- Installing from a real HTTPS address. Neither Netlify nor GitHub Pages has been tried with this project.
- The two larger on-device models (Moonshine Base, Whisper Base), and on-device speed with graphics
  acceleration.
- The native iPhone and Android apps have not been compiled or run on a phone.

A sensible first trial: publish the site, install it on one laptop, record a real one-hour meeting, and
transcribe it once with Groq and once on the device.

## Running the checks

```
npm test
```

runs every check file in `tests` one after another and prints one line for each. `npm test -- e2e` runs one of
them. They need Playwright with its Chromium browser, plus `ffmpeg`, `ffprobe`, `unzip` and `pdftotext`. These
are tools for a developer's computer and are not part of `npm install`.

- `tests/e2e.spec.mjs` is the start-to-finish journey described above. `LONGHAND_HEAVY=1 node tests/e2e.spec.mjs`
  adds the full-size 20 hour check.
- `tests/device.spec.mjs` runs real on-device transcription. It is skipped when `www/models` is not there,
  so put the model in place (see above) if you want that check to run.
- The others cover one area each: `recorder`, `stt` (transcription), `notes`, `export`, `ui` and `native`.

Seven of the eight check files play a recording through a fake microphone. Those recordings live in
`tests/fixtures` and are committed, so nothing needs to be built before `npm test`. They are synthesised
speech; `node scripts/make-fixtures.mjs` rebuilds them and needs `espeak-ng`. Their timings are deliberate
and several checks measure against them, so read the notes at the top of that script before changing it.

## Where things are

| Folder | What it holds |
| --- | --- |
| `www` | The app. This is the folder that gets published. |
| `www/js` | The app's code: `recorder`, `stt` (speech to text), `notes`, `export`, `ui`, `core`. |
| `www/vendor`, `www/models` | Libraries and the speech model, as described above. |
| `scripts` | The local server, the vendor copy step and the offline file list builder. |
| `tests` | The automatic checks and their sound files. |
| `docs` | The native app guide and the screenshots. |
| `ios`, `android`, `plugins`, `fastlane` | The native phone apps. |
| `CONTRACT.md` | The technical agreement the parts of the app were built to. For developers. |

## Tell people they are being recorded

Before pressing Record, tell everyone in the room or on the call that you are recording, and why. In many places
the law requires their agreement. For a sermon or a public talk, check with the speaker or the organiser first.
