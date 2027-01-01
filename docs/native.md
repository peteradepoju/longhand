# Longhand on iPhone and Android: the native apps

This page is for the owner of Longhand. It explains what the phone apps add, what they cost, what has to be
done to get them onto phones, who does each step, and what has and has not been tested so far.

You do not need to read code to follow it. Where a step needs someone comfortable with GitHub, it says
"helper". Plan for about two hours of a helper's time in total, once.

## What the phone apps give you

Longhand already works in a web browser. On a phone, a browser stops recording when the screen locks or when
you switch to another app. Apple and Google only allow locked-screen recording for apps that are installed as
real apps. The native apps are the same Longhand, wrapped so that:

- Recording continues with the screen locked and the phone in a pocket or on a lectern.
- Recording continues for a whole day. The audio is written in small files a few minutes long, so a crash or a
  flat battery loses at most the last few minutes.
- After a phone call, recording picks itself up again and the transcript shows the gap.
- If the app is closed by accident, the audio recorded so far is recovered the next time you open it.

Everything else (transcripts, notes, exports) is the same code as the web app.

### Things to know before you rely on it

- **Size.** The phones record a format called AAC. Expect about 7 MB per hour on the Smallest and Balanced
  settings and about 11 MB per hour on Clearer. A 20 hour day is roughly 150 to 220 MB.
- **Silence is not skipped on phones yet.** The web version can leave out long silences in all-day mode. The
  phone apps keep every second. This is the main feature still missing from the phone apps, and the reason is
  structural rather than an oversight. See "What silence skipping would take" below.
- **Swiping the app away on an iPhone stops the recording.** Locking the phone or opening another app is fine.
  Force-quitting is not. What was recorded up to that moment is kept.
- **Phone calls take the microphone.** Recording pauses for the length of the call and resumes afterwards.
- **Battery.** For an all-day recording, keep the phone on a charger.
- **Some Android phones close background apps to save battery** (Samsung, Xiaomi, Huawei and others). If an
  Android recording stops by itself, open the phone's Settings, find Longhand under Apps, then Battery, and
  choose "Unrestricted".
- **Google Docs export** is only in the web version. On a phone, export as Word and open it in Google Docs.
- **Exports in the phone apps open the share sheet** rather than saving straight to a folder, because that is
  where "Save to Files", Drive and Mail live on both systems. The file is written into the app's cache folder
  first and the next export clears it, so the copy the person keeps is the one they chose in the sheet. This
  path has been tested against stand-ins for the two plugins, never on a real phone.

## What silence skipping would take

On the web, the microphone feeds an audio graph that stays up for the whole recording, and the encoder is
attached to it and detached from it as speech comes and goes. The graph keeps measuring the room while nothing
is being written, so the recorder can hear the next word arrive, and a short ring buffer means the start of
that word is not clipped.

The phone apps are built on `AVAudioRecorder` (iOS) and `MediaRecorder` (Android). Both are one object that
opens the microphone and writes the file together, with no access to the audio itself, only a loudness
reading. Three things follow, and together they rule out a small fix:

- Pausing either one closes the file and lets the microphone go. While paused, there is nothing left to
  measure, so the recorder cannot tell when speech comes back. The existing `pause` and `resume` methods
  therefore cannot be driven from JavaScript to do this.
- Neither API hands over the audio, so there is no way to keep a ring buffer of the moment before speech was
  detected. Anything built on them clips the start of the first word after a silence.
- On iOS the loudness reading is skipped while the app is in the background (see `levelTick`), which is
  exactly when an all-day recording runs. Silence would go unnoticed with the screen locked.

Doing it properly means capturing at a lower level on both platforms: `AVAudioEngine` with a tap feeding
`AVAudioConverter` on iOS, and `AudioRecord` feeding `MediaCodec` on Android. That is a rewrite of the part of
each app that matters most, so it should be done with a real phone in the loop rather than blind. It would pay
for itself twice over: the same change lets both apps write proper MP4 audio instead of the raw AAC streams
they label `.m4a` today, which is the other unverified thing about the phone apps (they may be rejected by
Groq and OpenAI as they stand).

Android is the place to start, because a debug APK can be installed from any Actions run today, while an
iPhone build needs the Apple Developer Program first.

## What it costs

| Item | Cost | Needed for |
| --- | --- | --- |
| Apple Developer Program | 99 USD per year | Any iPhone install, including TestFlight |
| Google Play developer account | 25 USD once | Only if you want to be in the Play Store |
| Sharing the Android app file directly | Free | Android without the Play Store |
| GitHub Actions build time | Free for public projects. Private projects have a free monthly allowance, and Mac build minutes use it up faster than Linux minutes. Check GitHub's current pricing. | Building the apps |

You do not need to own a Mac. The iPhone app is built on GitHub's Mac computers.

## What has been tested, and what has not

Please read this part. It is the honest state of the work.

**Tested**

- The web side of the recorder bridge: starting, pausing, resuming and stopping, copying each finished audio
  file into the app's library, exact totals, recovery after the app is killed, and carrying on after the page
  is reloaded. This is tested automatically (`node tests/native.spec.mjs`) against a stand-in for the phone,
  using real AAC audio.
- The project setup: the Capacitor tools ran successfully on Linux and produced the iPhone project
  (`ios/App/App.xcodeproj`) and the Android project (`android/`), with the recorder plugin linked into both.

**Not tested**

- **The Swift code (iPhone) and the Kotlin code (Android) have not been compiled.** They were written on a
  Linux machine, which cannot build iPhone or Android apps. The first run of the GitHub workflows is the
  compile check. It is normal for a first compile to turn up a few small errors. They show in the run's log and
  are quick for a developer to fix.
- Nothing has run on a real phone yet. Locked-screen recording, phone call interruptions, Bluetooth
  microphones, battery use over a full day, and the TestFlight upload all need a real device and a real Apple
  account to check.
- The release automation (`fastlane/Fastfile`) was written without a Mac and has not been run.
- On-device transcription inside the phone apps has not been tried. Cloud transcription is the safer choice on
  a phone until it has.

A sensible order: get the compile checks green (free, no accounts needed), install the Android test build on
one phone, then do the Apple steps.

## Step 0: put the project on GitHub (helper, 15 minutes)

The builds run on GitHub. The project folder needs to be a GitHub repository.

1. Create a repository on github.com (private is fine) and push this project to it.
2. Open the repository's **Actions** tab. Two workflows appear after the first push: **iOS** and **Android**.
3. Each push runs a compile check for both. A green tick means the native code compiles. A red cross means it
   did not: open the run, read the error, and fix it or send it to a developer.

## iPhone, through TestFlight

TestFlight is Apple's own app for trying apps before they are in the App Store. It is the simplest way to get
Longhand onto your iPhone and your clients' iPhones.

### 1. Join the Apple Developer Program (you, 1 to 2 days of waiting)

1. Go to developer.apple.com/programs and choose Enroll.
2. Sign in with your Apple ID. Two-factor authentication must be on.
3. Enrol as an individual (quickest) or as an organisation (Apple asks for a D-U-N-S number, which takes
   longer).
4. Pay 99 USD. Approval usually takes a day or two.

### 2. Register the app with Apple (you, 15 minutes)

1. At developer.apple.com/account, open **Certificates, IDs & Profiles**, then **Identifiers**, then the plus
   button. Choose **App IDs**, then **App**. Description: Longhand. Bundle ID: choose **Explicit** and type
   `app.longhand.recorder`. Save.
   If Apple says that bundle ID is taken, use one of your own, such as `com.yourname.longhand`, and tell your
   helper. They will add it to the GitHub settings as `APP_IDENTIFIER` (see the table below).
2. At appstoreconnect.apple.com, open **Apps**, then the plus button, then **New App**. Platform: iOS. Name:
   Longhand (if the name is taken, try "Longhand Recorder"). Bundle ID: pick the one you just registered.
   SKU: any short word, for example `longhand`.
3. On the same site open **Users and Access**, then **Integrations**, then **App Store Connect API**. Create a
   key with the role **App Manager**. Download the file (it ends in `.p8`; Apple lets you download it only
   once). Write down the **Key ID** and the **Issuer ID** shown on that page.
4. Your **Team ID** is at developer.apple.com/account under Membership details. It is ten letters and digits.

Give the `.p8` file, the Key ID, the Issuer ID and the Team ID to your helper in a safe way (not by ordinary
email if you can avoid it).

### 3. Set up signing (helper, 45 minutes)

Apple requires every app to be signed with a certificate. A tool called fastlane match keeps that certificate,
encrypted, in a second private repository so the build machine can use it.

1. Create an empty private repository, for example `longhand-certificates`.
2. Create a GitHub personal access token that can read and write that repository.
3. In the Longhand repository open **Settings**, then **Secrets and variables**, then **Actions**, and add
   these secrets:

| Secret | What it is |
| --- | --- |
| `APPLE_TEAM_ID` | The ten-character Team ID |
| `ASC_KEY_ID` | The Key ID of the App Store Connect API key |
| `ASC_ISSUER_ID` | The Issuer ID from the same page |
| `ASC_KEY_P8_BASE64` | The `.p8` file, base64 encoded (see below) |
| `MATCH_GIT_URL` | The https address of the certificates repository, ending in `.git` |
| `MATCH_GIT_BASIC_AUTHORIZATION` | base64 of `github-username:personal-access-token` |
| `MATCH_PASSWORD` | A long passphrase you invent. It encrypts the certificates. Keep a copy somewhere safe. |

   Optional, under the **Variables** tab rather than Secrets: `APP_IDENTIFIER`, only if the bundle ID is not
   `app.longhand.recorder`.

   To base64 encode on a Mac: `base64 -i AuthKey_XXXXXXXXXX.p8 | pbcopy` and
   `printf 'username:token' | base64`. On Windows PowerShell:
   `[Convert]::ToBase64String([IO.File]::ReadAllBytes("AuthKey_XXXXXXXXXX.p8"))` and
   `[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("username:token"))`.

4. Open **Actions**, choose **iOS**, press **Run workflow**, pick **setup-signing** and run it. This creates
   the certificate and the profile and stores them. It is needed once.

### 4. Send a build to TestFlight (helper or you, 20 minutes of waiting)

1. Open **Actions**, choose **iOS**, press **Run workflow**, pick **testflight** and run it.
2. When it finishes, the build appears in App Store Connect under **TestFlight** after Apple has processed it
   (usually 10 to 30 minutes).

### 5. Install it yourself (you, 5 minutes)

1. Install the **TestFlight** app from the App Store on your iPhone.
2. In App Store Connect, under **TestFlight**, create an **Internal Testing** group and add yourself. You get
   an email invitation. Open it on the phone and install Longhand.
3. The first time you press Record, allow the microphone. Then lock the phone and check that the recording
   carries on. The red or orange microphone indicator at the top of the screen shows that it is.

### 6. Share it with clients through a public link (you, 15 minutes, then about a day for Apple)

1. In App Store Connect, under **TestFlight**, fill in **Test Information**: what to test, a contact email, and
   a link to a privacy policy. Apple requires these before outside testers can join.
2. Create an **External Testing** group, add the build, and submit it for Beta App Review. The first review
   usually takes about a day. Later builds are usually approved within minutes.
3. In that group, turn on **Public Link**. Apple gives you a web address.
4. Send that address to your clients. They install TestFlight from the App Store, open your link on their
   iPhone, and tap Install. Up to 10,000 people can join this way.

Two things to remember about TestFlight:

- **Each build stops working after 90 days.** Run the testflight workflow again at least every two to three
  months. Testers get the new build as an ordinary update and keep their recordings.
- A TestFlight app is clearly marked as a test version. When you want Longhand in the App Store itself, the
  same build can be submitted for full review from App Store Connect. That needs screenshots, a description and
  privacy answers, and is a separate piece of work.

## Android

### The test build (free, no accounts)

Every push builds an installable file. Open the **Android** run in the Actions tab and download
**longhand-debug-apk**. Unzip it, send `app-debug.apk` to an Android phone, and open it. The phone asks you to
allow installing from this source.

This build is for trying the app only. Each test build is signed with a throwaway key, so a newer test build
cannot update an older one: the phone makes you uninstall first, and uninstalling deletes the recordings
stored in the app. Do not keep real recordings in a test build.

### The real build (helper, 30 minutes once)

A real build is signed with your own key, so updates install over the top and keep everything.

1. Create the key once, on any computer with Java:
   `keytool -genkeypair -v -keystore longhand-release.keystore -alias longhand -keyalg RSA -keysize 2048 -validity 10000`
   It asks for a password. **Keep this file and its password for good.** Without them you can never update
   the app for people who already have it.
2. Add these secrets to the Longhand repository:

| Secret | What it is |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | The keystore file, base64 encoded |
| `ANDROID_KEYSTORE_PASSWORD` | The keystore password |
| `ANDROID_KEY_ALIAS` | `longhand` (the alias used above) |
| `ANDROID_KEY_PASSWORD` | The key password (the same as the keystore password unless you chose another) |

3. Open **Actions**, choose **Android**, press **Run workflow**, tick **release**, and run it. Download
   **longhand-release** from the finished run. It holds an `.apk` (for sharing directly) and an `.aab` (for
   the Play Store).

### Two ways to give it to clients

**Share the file directly (free).** Send clients the release `.apk`. They open it and allow the install.
Android shows a warning because the app did not come from the Play Store. Google has been tightening the rules
for apps installed this way, including asking developers to verify their identity, so check the current rules
before you depend on this for many people.

**Google Play (25 USD once).** Sign up at play.google.com/console. Create the app, upload the `.aab`, and fill
in the store listing, the privacy policy link and the Data safety form. Because Longhand records with the
screen off, Play asks you to declare its "microphone foreground service" and explain why (a short description:
"records meetings and sermons the user starts, including while the screen is locked"). New personal accounts
must also run a closed test with a small group of testers for two weeks before the app can be public. Google's
internal and closed testing tracks work much like TestFlight: you invite people by email or by a link.

## When something goes wrong

- **The iOS or Android compile check is red.** Open the run and look for the first line marked `error:`. This
  is expected on the first run (see "Not tested" above). Send the log to a developer.
- **setup-signing or testflight fails with "Missing settings".** One of the secrets is empty or misnamed.
- **testflight fails while signing.** Check that the bundle ID registered with Apple matches `APP_IDENTIFIER`
  (or `app.longhand.recorder`), and that setup-signing has been run once and succeeded.
- **Recording stops when the iPhone locks.** Make sure you are using the installed app from TestFlight, not the
  website in Safari.
- **An Android recording stops after a while.** See the battery note near the top of this page.

## For developers

- Capacitor 8.7.2 (pin it: Capacitor 9's CLI needs Node 24). Web folder `www`, app id `app.longhand.recorder`.
- After changing anything under `www/`, run `npx cap sync`. CI does this on every build, and the copied web
  files are not committed.
- Plugin: `plugins/recorder-bridge` (JS name `RecorderBridge`). iOS: `ios/Sources/RecorderBridgePlugin`
  (AVAudioRecorder, ADTS AAC 16 kHz mono, files in Application Support/Recordings). Android:
  `android/src/main/java/app/longhand/recorderbridge` (MediaRecorder in a microphone foreground service, files
  in `filesDir/recordings`). Both keep an `index.json` of finished files beside the audio.
- Web side: `www/js/recorder/native-recorder.js`. It uses `globalThis.Capacitor` only, with no imports from
  `@capacitor/*`, because the web app has no bundler.
- Plugin API beyond the contract: `getStatus` also returns `startedAt`; segments carry `truncated`; Android
  sends a `stopped` event when Stop is tapped on the notification.
- Tests: `node tests/native.spec.mjs` (web side against a fake plugin; structural checks of the native files).
