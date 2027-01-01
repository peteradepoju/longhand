import AVFoundation
import Foundation
import UIKit

enum RecorderState: String {
    case idle, recording, paused, interrupted
}

/// An error with a message written for the person using the app, not for a developer.
struct RecorderFailure: Error {
    let code: String
    let message: String
}

protocol AudioSegmentRecorderDelegate: AnyObject {
    func segmentRecorder(didClose segment: [String: Any])
    func segmentRecorder(interruptedBecause reason: String)
    func segmentRecorderDidResume()
    func segmentRecorder(level rms: Double)
}

/// Records speech for many hours as a chain of small, standalone AAC files.
///
/// Why a chain of files: each file is a few minutes long, can be handed to the web layer and deleted while the
/// recording carries on, and a crash costs at most the file being written. The files are ADTS AAC (".aac"), which
/// has no header to finalise, so even a file cut off by a crash still plays.
///
/// Everything that touches the recorder runs on one serial queue. A pause or an interruption always closes the
/// current file and a resume opens a new one, so the audio inside one file is continuous and a position in the
/// file maps to the wall clock by simple addition.
final class AudioSegmentRecorder: NSObject, AVAudioRecorderDelegate {
    weak var delegate: AudioSegmentRecorderDelegate?

    private let queue = DispatchQueue(label: "app.longhand.recorder")
    private var index: SegmentIndex?
    private var state: RecorderState = .idle

    private var recorder: AVAudioRecorder?
    private var currentFile: String?
    private var currentStartWall: Double = 0
    private var lastAliveWall: Double = 0
    private var startedAt: Double = 0

    private var bitrate = 24000
    private var segmentSeconds: Double = 300
    private var useBitrateKey = true

    private var rotateTimer: DispatchSourceTimer?
    private var levelTimer: DispatchSourceTimer?
    private var inBackground = false
    private var deadTicks = 0
    private var restartTimes: [Double] = []
    private var observers: [NSObjectProtocol] = []

    override init() {
        super.init()
        index = try? SegmentIndex(folder: AudioSegmentRecorder.recordingsFolder())
        observeSystem()
    }

    deinit {
        observers.forEach { NotificationCenter.default.removeObserver($0) }
        rotateTimer?.cancel()
        levelTimer?.cancel()
    }

    // MARK: - Public API (safe to call from any thread)

    func start(bitrate: Int, segmentSeconds: Double, completion: @escaping (Result<Double, RecorderFailure>) -> Void) {
        queue.async {
            guard self.state == .idle else {
                completion(.failure(RecorderFailure(code: "ALREADY_RECORDING", message: "A recording is already running.")))
                return
            }
            // Below 8 kbps AAC is not intelligible, and above 64 kbps there is nothing to gain for 16 kHz speech.
            self.bitrate = min(max(bitrate, 8000), 64000)
            // Never rotate faster than every 10 seconds: each rotation costs a few milliseconds of audio.
            self.segmentSeconds = max(segmentSeconds, 10)
            self.useBitrateKey = true
            self.restartTimes = []
            do {
                try self.activateSession()
                try self.beginSegment()
            } catch let failure as RecorderFailure {
                completion(.failure(failure))
                return
            } catch {
                completion(.failure(RecorderFailure(
                    code: "MIC_BUSY",
                    message: "The microphone could not be started. Another app or a phone call may be using it.")))
                return
            }
            self.state = .recording
            self.startedAt = self.currentStartWall
            self.startTimers()
            completion(.success(self.startedAt))
        }
    }

    func pause(completion: @escaping () -> Void) {
        queue.async {
            if self.state == .recording {
                self.closeSegment()
                self.stopTimers()
                self.state = .paused
            }
            completion()
        }
    }

    /// Resumes after a pause, and also after an interruption when the person taps Resume.
    func resume(completion: @escaping (RecorderFailure?) -> Void) {
        queue.async {
            switch self.state {
            case .recording:
                completion(nil)
            case .idle:
                completion(RecorderFailure(code: "NOT_RECORDING", message: "There is no recording to resume."))
            case .paused, .interrupted:
                let wasInterrupted = self.state == .interrupted
                do {
                    try self.activateSession()
                    try self.beginSegment()
                } catch {
                    completion(RecorderFailure(
                        code: "MIC_BUSY",
                        message: "The microphone is still in use by another app or a call. Try again when it has finished."))
                    return
                }
                self.state = .recording
                self.startTimers()
                if wasInterrupted { self.delegate?.segmentRecorderDidResume() }
                completion(nil)
            }
        }
    }

    func stop(completion: @escaping () -> Void) {
        queue.async {
            self.closeSegment()
            self.stopTimers()
            if self.state != .idle {
                self.state = .idle
                // Hand the audio hardware back so other apps (music, calls) return to normal.
                try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            }
            completion()
        }
    }

    func status(completion: @escaping ([String: Any]) -> Void) {
        queue.async {
            let running = self.state != .idle
            completion([
                "state": self.state.rawValue,
                "elapsedMs": running ? max(0, AudioSegmentRecorder.nowMs() - self.startedAt) : 0,
                "startedAt": running ? self.startedAt : 0
            ])
        }
    }

    /// Finished files the web layer has not collected yet, including files left behind by a crash.
    func listSegments(completion: @escaping ([[String: Any]]) -> Void) {
        queue.async {
            guard let index = self.index else { completion([]); return }
            index.recoverLeftovers(except: self.currentFile)
            completion(index.finished().map { self.payload($0) })
        }
    }

    func deleteSegment(uri: String, completion: @escaping () -> Void) {
        queue.async {
            // Only the file name is used, so a crafted path can never delete anything outside the Recordings folder.
            let name = URL(string: uri)?.lastPathComponent ?? (uri as NSString).lastPathComponent
            if !name.isEmpty, name != self.currentFile, name.hasSuffix(".aac") {
                self.index?.remove(file: name)
            }
            completion()
        }
    }

    // MARK: - Files

    private static func nowMs() -> Double {
        return Date().timeIntervalSince1970 * 1000
    }

    private static func recordingsFolder() -> URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return base.appendingPathComponent("Recordings", isDirectory: true)
    }

    private func requireIndex() throws -> SegmentIndex {
        if let index = index { return index }
        do {
            let created = try SegmentIndex(folder: AudioSegmentRecorder.recordingsFolder())
            index = created
            return created
        } catch {
            throw RecorderFailure(
                code: "STORAGE",
                message: "Longhand could not create its recordings folder. The phone may be out of storage.")
        }
    }

    private func payload(_ entry: SegmentEntry) -> [String: Any] {
        let folder = index?.folder ?? AudioSegmentRecorder.recordingsFolder()
        return [
            "uri": folder.appendingPathComponent(entry.file).absoluteString,
            "startWall": entry.startWall,
            "endWall": entry.endWall,
            "audioMs": entry.audioMs,
            "bytes": entry.bytes,
            "mime": "audio/aac",
            "truncated": entry.truncated
        ]
    }

    // MARK: - Audio session

    private func activateSession() throws {
        let session = AVAudioSession.sharedInstance()
        // playAndRecord + mixWithOthers: recording carries on while the person plays a video or takes part in
        // a call on speaker, and starting Longhand does not silence their music.
        try session.setCategory(.playAndRecord, mode: .default, options: [.mixWithOthers, .defaultToSpeaker])
        try session.setActive(true)
        // The folder must stay writable while the phone is locked, which is the whole point of the native app.
        if let folder = index?.folder {
            try? FileManager.default.setAttributes(
                [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
                ofItemAtPath: folder.path)
        }
    }

    // MARK: - Segments

    /// Creates the next file and gets the encoder ready, without starting it.
    private func prepareRecorder() throws -> (AVAudioRecorder, String) {
        let folder = try requireIndex().folder
        let name = "seg-\(Int64(AudioSegmentRecorder.nowMs())).aac"
        let url = folder.appendingPathComponent(name)
        var settings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: 16000.0,
            AVNumberOfChannelsKey: 1,
            AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue
        ]
        if useBitrateKey { settings[AVEncoderBitRateKey] = bitrate }

        if let made = try? AVAudioRecorder(url: url, settings: settings) {
            made.isMeteringEnabled = true
            if made.prepareToRecord() { return (made, name) }
        }
        try? FileManager.default.removeItem(at: url)
        if useBitrateKey {
            // The AAC encoder only accepts certain bit rates at 16 kHz and the list differs between devices.
            // Rather than fail, let the encoder pick its own rate.
            useBitrateKey = false
            return try prepareRecorder()
        }
        throw RecorderFailure(
            code: "RECORDER_FAILED",
            message: "Recording could not start. The phone may be out of storage, or another app is using the microphone.")
    }

    private func discard(_ prepared: (AVAudioRecorder, String)) {
        prepared.0.delegate = nil
        prepared.0.stop()
        if let folder = index?.folder {
            try? FileManager.default.removeItem(at: folder.appendingPathComponent(prepared.1))
        }
    }

    private func beginSegment(prepared: (AVAudioRecorder, String)? = nil) throws {
        let pair: (AVAudioRecorder, String)
        if let prepared = prepared {
            pair = prepared
        } else {
            pair = try prepareRecorder()
        }
        guard pair.0.record() else {
            discard(pair)
            throw RecorderFailure(
                code: "MIC_BUSY",
                message: "The microphone could not be started. Another app or a phone call may be using it.")
        }
        pair.0.delegate = self
        recorder = pair.0
        currentFile = pair.1
        currentStartWall = AudioSegmentRecorder.nowMs()
        lastAliveWall = currentStartWall
        deadTicks = 0
        try requireIndex().markOpen(file: pair.1, startWall: currentStartWall)
    }

    /// Finishes the file being written and tells the web layer about it. Does nothing when no file is open.
    private func closeSegment(truncated: Bool = false, recorderIsDead: Bool = false) {
        guard let rec = recorder, let file = currentFile else { return }
        let wasRecording = !recorderIsDead && rec.isRecording
        // currentTime reads 0 once the recorder has stopped, so it has to be read first.
        let recordedMs = recorderIsDead ? 0 : rec.currentTime * 1000
        let now = AudioSegmentRecorder.nowMs()

        rec.delegate = nil   // this stop is ours; the delegate is only for stops we did not ask for
        if !recorderIsDead { rec.stop() }
        recorder = nil
        currentFile = nil

        // When the system had already paused the recorder (an interruption), "now" is later than the last audio.
        // The level timer notes the last moment the recorder was seen running, and that is the honest end time.
        let endWall = wasRecording ? now : max(lastAliveWall, currentStartWall)
        let span = endWall - currentStartWall
        let audioMs = (recordedMs >= 100 && recordedMs <= span + 2000) ? recordedMs : span

        guard let entry = index?.close(file: file, endWall: endWall, audioMs: audioMs, truncated: truncated) else { return }
        delegate?.segmentRecorder(didClose: payload(entry))
    }

    /// Regular rotation. The next encoder is prepared before the current one stops, so the join between two
    /// files loses only a few milliseconds.
    private func rotate() {
        guard state == .recording else { return }
        let prepared = try? prepareRecorder()
        closeSegment()
        do {
            try beginSegment(prepared: prepared)
        } catch {
            enterInterrupted(reason: "Recording stopped because the microphone could not be restarted. Open Longhand and tap Resume.")
        }
    }

    /// Used when something went wrong with the current file: close it and carry on in a new one.
    private func restartSegment(failureReason: String) {
        guard state == .recording else { return }
        if tooManyRestarts() {
            enterInterrupted(reason: failureReason)
            return
        }
        closeSegment()
        do {
            try beginSegment()
        } catch {
            enterInterrupted(reason: failureReason)
        }
    }

    /// Stops a broken recorder from restarting in a tight loop (a full disk fails again at once).
    private func tooManyRestarts() -> Bool {
        let now = AudioSegmentRecorder.nowMs()
        restartTimes = restartTimes.filter { now - $0 < 30000 }
        restartTimes.append(now)
        return restartTimes.count > 3
    }

    // MARK: - Interruptions

    private func enterInterrupted(reason: String) {
        closeSegment()
        stopTimers()
        state = .interrupted
        delegate?.segmentRecorder(interruptedBecause: reason)
    }

    /// Right after a call ends the microphone can still be busy for a moment, so try a few times.
    private func tryAutoResume(attempt: Int = 0) {
        guard state == .interrupted else { return }
        do {
            try activateSession()
            try beginSegment()
            state = .recording
            startTimers()
            delegate?.segmentRecorderDidResume()
        } catch {
            guard attempt < 3 else { return }
            queue.asyncAfter(deadline: .now() + 2) { [weak self] in
                self?.tryAutoResume(attempt: attempt + 1)
            }
        }
    }

    private func handleInterruption(_ info: [AnyHashable: Any]?) {
        guard let raw = info?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        switch type {
        case .began:
            guard state == .recording else { return }
            enterInterrupted(reason: "A phone call or another app took over the microphone.")
        case .ended:
            guard state == .interrupted else { return }
            let optionsRaw = info?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
            // iOS says whether it is appropriate to carry on. When it does not, the recording stays interrupted
            // until the person opens the app (see appBecameActive) or taps Resume.
            if AVAudioSession.InterruptionOptions(rawValue: optionsRaw).contains(.shouldResume) {
                tryAutoResume()
            }
        @unknown default:
            break
        }
    }

    private func handleRouteChange(_ info: [AnyHashable: Any]?) {
        guard state == .recording,
              let raw = info?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: raw) else { return }
        switch reason {
        case .oldDeviceUnavailable, .newDeviceAvailable:
            // A headset was unplugged or a Bluetooth microphone connected. Give the new input half a second to
            // settle, then start a fresh file so every file comes from one input.
            queue.asyncAfter(deadline: .now() + 0.5) { [weak self] in
                self?.restartSegment(failureReason: "The microphone changed and recording could not continue. Open Longhand and tap Resume.")
            }
        default:
            break
        }
    }

    /// iOS restarted its audio system (rare). Every audio object we hold is now useless and must be rebuilt.
    private func handleMediaServicesReset() {
        let wasRecording = state == .recording
        closeSegment(truncated: true, recorderIsDead: true)
        guard wasRecording else { return }
        do {
            try activateSession()
            try beginSegment()
        } catch {
            stopTimers()
            state = .interrupted
            delegate?.segmentRecorder(interruptedBecause: "The phone restarted its audio system and recording could not continue. Open Longhand and tap Resume.")
        }
    }

    private func appBecameActive() {
        // With the app on screen iOS lets us take the microphone back, so an interruption that never sent its
        // "ended" notice (this happens) heals itself as soon as the person looks at the app.
        if state == .interrupted { tryAutoResume(attempt: 3) }
    }

    private func observeSystem() {
        let center = NotificationCenter.default
        observers.append(center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: nil) { [weak self] note in
            let info = note.userInfo
            self?.queue.async { self?.handleInterruption(info) }
        })
        observers.append(center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: nil) { [weak self] note in
            let info = note.userInfo
            self?.queue.async { self?.handleRouteChange(info) }
        })
        observers.append(center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: nil) { [weak self] _ in
            self?.queue.async { self?.handleMediaServicesReset() }
        })
        observers.append(center.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: nil) { [weak self] _ in
            self?.queue.async { self?.setBackground(true) }
        })
        observers.append(center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: nil) { [weak self] _ in
            self?.queue.async { self?.setBackground(false) }
        })
        observers.append(center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: nil) { [weak self] _ in
            self?.queue.async { self?.appBecameActive() }
        })
    }

    // MARK: - AVAudioRecorderDelegate (called by the system, not on our queue)

    func audioRecorderEncodeErrorDidOccur(_ recorder: AVAudioRecorder, error: Error?) {
        queue.async {
            guard recorder === self.recorder else { return }
            self.restartSegment(failureReason: "Recording stopped because of an audio error. The phone may be out of storage.")
        }
    }

    func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully flag: Bool) {
        queue.async {
            // We remove the delegate before our own stops, so arriving here means the system ended the file.
            guard recorder === self.recorder else { return }
            self.restartSegment(failureReason: "Recording stopped unexpectedly. The phone may be out of storage.")
        }
    }

    // MARK: - Timers

    private func startTimers() {
        stopTimers()

        let rotate = DispatchSource.makeTimerSource(queue: queue)
        rotate.schedule(deadline: .now() + segmentSeconds, repeating: segmentSeconds, leeway: .seconds(1))
        rotate.setEventHandler { [weak self] in self?.rotate() }
        rotate.resume()
        rotateTimer = rotate

        let level = DispatchSource.makeTimerSource(queue: queue)
        level.setEventHandler { [weak self] in self?.levelTick() }
        levelTimer = level
        scheduleLevelTimer()
        level.resume()
    }

    private func stopTimers() {
        rotateTimer?.cancel()
        rotateTimer = nil
        levelTimer?.cancel()
        levelTimer = nil
    }

    /// The meter needs five updates a second, but only while someone can see it. With the screen locked the
    /// timer is only a health check, and once a second is kinder to the battery over a twenty hour day.
    private func scheduleLevelTimer() {
        let interval: Double = inBackground ? 1.0 : 0.2
        levelTimer?.schedule(deadline: .now() + interval, repeating: interval, leeway: .milliseconds(50))
    }

    private func setBackground(_ value: Bool) {
        inBackground = value
        scheduleLevelTimer()
    }

    private func levelTick() {
        guard state == .recording, let rec = recorder else { return }
        if rec.isRecording {
            lastAliveWall = AudioSegmentRecorder.nowMs()
            deadTicks = 0
            guard !inBackground else { return }
            rec.updateMeters()
            // averagePower is in decibels relative to full scale (0 is the loudest, -160 is silence).
            let rms = pow(10.0, Double(rec.averagePower(forChannel: 0)) / 20.0)
            delegate?.segmentRecorder(level: min(max(rms, 0), 1))
        } else {
            // The recorder stopped without telling us. Give a real interruption two seconds to announce itself,
            // then try to carry on in a new file.
            deadTicks += 1
            let limit = inBackground ? 2 : 10
            if deadTicks >= limit {
                deadTicks = 0
                restartSegment(failureReason: "Recording stopped because the microphone became unavailable. Open Longhand and tap Resume.")
            }
        }
    }
}
