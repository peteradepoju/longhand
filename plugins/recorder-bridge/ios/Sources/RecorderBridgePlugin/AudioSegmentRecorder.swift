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
/// Why an engine and not AVAudioRecorder. AVAudioRecorder opens the microphone and writes the file as one unit,
/// so the only way to stop writing is to let the microphone go, and then nothing is left to listen with: the
/// recorder cannot tell when speech comes back, and iOS stops reporting loudness in the background anyway.
/// Tapping AVAudioEngine gives the audio itself, so the microphone can stay open for the whole recording while
/// the encoder is fed only while someone is speaking. That is what lets an all-day recording skip the quiet
/// hours. A skipped stretch ends one file and the next begins when speech returns, so it reaches the web layer
/// as a gap between two files.
///
/// Everything that touches the recorder runs on one serial queue; the microphone tap hands its audio to that
/// queue rather than doing work on the audio thread.
final class AudioSegmentRecorder: NSObject {
    weak var delegate: AudioSegmentRecorderDelegate?

    private let queue = DispatchQueue(label: "app.longhand.recorder")
    private var index: SegmentIndex?
    private var state: RecorderState = .idle

    private let engine = AVAudioEngine()
    private var resampler: AVAudioConverter?
    private var encoder: PcmAacEncoder?
    private var pcmFormat: AVAudioFormat?
    private var tapped = false

    private var handle: FileHandle?
    private var currentFile: String?
    private var currentStartWall: Double = 0
    private var currentFrames: Int64 = 0
    private var lastAliveWall: Double = 0
    private var startedAt: Double = 0

    private var bitrate = 24000
    private var segmentSeconds: Double = 300
    private var skipSilence = false

    private var healthTimer: DispatchSourceTimer?
    private var inBackground = false
    private var restartTimes: [Double] = []
    private var observers: [NSObjectProtocol] = []

    // Voice detection, matching the browser's worklet and the Android side.
    private static let minThreshold = 0.008
    private static let noiseRatio = 3.0
    private static let noiseCap = 0.02
    private static let hangoverMs: Double = 300
    /// Shorter gaps are part of natural speech. The browser uses the same three seconds.
    private static let silenceMs: Double = 3000
    /// Kept ahead of the encoder so the first word after a silence is not clipped.
    private static let prerollMs: Double = 400

    private var noiseFloor = AudioSegmentRecorder.minThreshold
    private var hangoverUntil: Double = 0
    private var quietSince: Double = 0
    private var preroll: [AVAudioPCMBuffer] = []
    private var lastLevelSent: Double = 0

    override init() {
        super.init()
        index = try? SegmentIndex(folder: AudioSegmentRecorder.recordingsFolder())
        observeSystem()
    }

    deinit {
        observers.forEach { NotificationCenter.default.removeObserver($0) }
        healthTimer?.cancel()
    }

    // MARK: - Public API (safe to call from any thread)

    func start(bitrate: Int, segmentSeconds: Double, skipSilence: Bool,
               completion: @escaping (Result<Double, RecorderFailure>) -> Void) {
        queue.async {
            guard self.state == .idle else {
                completion(.failure(RecorderFailure(code: "ALREADY_RECORDING", message: "A recording is already running.")))
                return
            }
            // Below 8 kbps AAC is not intelligible, and above 64 kbps there is nothing to gain for 16 kHz speech.
            self.bitrate = min(max(bitrate, 8000), 64000)
            // Never rotate faster than every 10 seconds: each rotation costs a few milliseconds of audio.
            self.segmentSeconds = max(segmentSeconds, 10)
            self.skipSilence = skipSilence
            self.restartTimes = []
            self.resetDetector()
            do {
                try self.activateSession()
                try self.startEngine()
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
            self.startedAt = AudioSegmentRecorder.nowMs()
            self.lastAliveWall = self.startedAt
            self.startHealthTimer()
            completion(.success(self.startedAt))
        }
    }

    func pause(completion: @escaping () -> Void) {
        queue.async {
            if self.state == .recording {
                self.stopEngine()
                self.closeSegment()
                self.stopHealthTimer()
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
                    try self.startEngine()
                } catch {
                    completion(RecorderFailure(
                        code: "MIC_BUSY",
                        message: "The microphone is still in use by another app or a call. Try again when it has finished."))
                    return
                }
                self.state = .recording
                self.startHealthTimer()
                if wasInterrupted { self.delegate?.segmentRecorderDidResume() }
                completion(nil)
            }
        }
    }

    func stop(completion: @escaping () -> Void) {
        queue.async {
            self.stopEngine()
            self.closeSegment()
            self.stopHealthTimer()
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

    // MARK: - Engine

    /// Opens the microphone and gets the converters ready. No file is opened until there is audio to put in one.
    private func startEngine() throws {
        stopEngine()

        let input = engine.inputNode
        let inputFormat = input.outputFormat(forBus: 0)
        guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
            throw RecorderFailure(code: "MIC_BUSY", message: "The microphone is not available. Another app or a phone call may be using it.")
        }
        guard let mono = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: PcmAacEncoder.sampleRate, channels: 1, interleaved: false),
              let down = AVAudioConverter(from: inputFormat, to: mono),
              let aac = PcmAacEncoder(bitrate: bitrate, pcmFormat: mono) else {
            throw RecorderFailure(code: "RECORDER_FAILED", message: "Recording could not start on this phone.")
        }
        pcmFormat = mono
        resampler = down
        encoder = aac

        input.installTap(onBus: 0, bufferSize: 4096, format: inputFormat) { [weak self] buffer, _ in
            guard let self = self else { return }
            // Copy, because the tap's buffer is reused as soon as this returns. The work itself happens on the
            // recorder's queue, never on the audio thread.
            guard let copy = AudioSegmentRecorder.copy(buffer) else { return }
            self.queue.async { self.take(copy) }
        }
        tapped = true

        engine.prepare()
        do {
            try engine.start()
        } catch {
            stopEngine()
            throw RecorderFailure(code: "MIC_BUSY", message: "The microphone could not be started. Another app or a phone call may be using it.")
        }
        lastAliveWall = AudioSegmentRecorder.nowMs()
    }

    private func stopEngine() {
        if tapped {
            engine.inputNode.removeTap(onBus: 0)
            tapped = false
        }
        if engine.isRunning { engine.stop() }
        resampler = nil
        encoder = nil
        preroll.removeAll()
    }

    private static func copy(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
        guard let out = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: buffer.frameLength) else { return nil }
        out.frameLength = buffer.frameLength
        let channels = Int(buffer.format.channelCount)
        let frames = Int(buffer.frameLength)
        if let from = buffer.floatChannelData, let to = out.floatChannelData {
            for c in 0..<channels { to[c].update(from: from[c], count: frames) }
        } else if let from = buffer.int16ChannelData, let to = out.int16ChannelData {
            for c in 0..<channels { to[c].update(from: from[c], count: frames) }
        } else {
            return nil
        }
        return out
    }

    // MARK: - One buffer of microphone audio

    private func take(_ raw: AVAudioPCMBuffer) {
        guard state == .recording, let resampler = resampler, let mono = pcmFormat else { return }
        lastAliveWall = AudioSegmentRecorder.nowMs()

        let ratio = mono.sampleRate / raw.format.sampleRate
        let capacity = AVAudioFrameCount(Double(raw.frameLength) * ratio) + 1024
        guard let converted = AVAudioPCMBuffer(pcmFormat: mono, frameCapacity: capacity) else { return }

        var error: NSError?
        var used = false
        let status = resampler.convert(to: converted, error: &error) { _, outStatus in
            if used {
                outStatus.pointee = .noDataNow
                return nil
            }
            used = true
            outStatus.pointee = .haveData
            return raw
        }
        guard status != .error, converted.frameLength > 0 else { return }

        let now = AudioSegmentRecorder.nowMs()
        let rms = AudioSegmentRecorder.rms(of: converted)
        track(rms, now)
        report(rms, now)

        if !skipSilence {
            if handle == nil && !openSegment(at: now) { return }
            write(converted)
        } else if speaking(now) {
            if handle == nil {
                // Hand over the moments just before speech was noticed, so no word starts clipped.
                let lead = preroll.reduce(0.0) { $0 + Double($1.frameLength) / PcmAacEncoder.sampleRate * 1000 }
                if !openSegment(at: now - lead) { return }
                for old in preroll { write(old) }
                preroll.removeAll()
            }
            write(converted)
        } else {
            if handle != nil { closeSegment() }
            remember(converted)
        }

        if handle != nil, currentAudioMs() >= segmentSeconds * 1000 {
            closeSegment()
            _ = openSegment(at: AudioSegmentRecorder.nowMs())
        }
    }

    private static func rms(of buffer: AVAudioPCMBuffer) -> Double {
        guard let data = buffer.floatChannelData else { return 0 }
        let frames = Int(buffer.frameLength)
        guard frames > 0 else { return 0 }
        var sum = 0.0
        let channel = data[0]
        for i in 0..<frames {
            let v = Double(channel[i])
            sum += v * v
        }
        return (sum / Double(frames)).squareRoot()
    }

    /// Follows the room's own noise and decides whether this buffer is speech.
    private func track(_ rms: Double, _ now: Double) {
        noiseFloor = rms < noiseFloor ? rms : min(AudioSegmentRecorder.noiseCap, noiseFloor * 0.99 + rms * 0.01)
        let threshold = max(noiseFloor * AudioSegmentRecorder.noiseRatio, AudioSegmentRecorder.minThreshold)
        if rms >= threshold {
            hangoverUntil = now + AudioSegmentRecorder.hangoverMs
            quietSince = 0
        } else if now >= hangoverUntil && quietSince == 0 {
            quietSince = now
        }
    }

    /// False only once the room has been quiet for longer than a pause between sentences.
    private func speaking(_ now: Double) -> Bool {
        return quietSince == 0 || now - quietSince < AudioSegmentRecorder.silenceMs
    }

    private func resetDetector() {
        noiseFloor = AudioSegmentRecorder.minThreshold
        hangoverUntil = 0
        quietSince = 0
        preroll.removeAll()
    }

    /// The meter needs five updates a second, but only while someone can see it. With the screen locked there
    /// is nothing to show, and over a twenty hour day the saved messages matter for the battery.
    private func report(_ rms: Double, _ now: Double) {
        let every: Double = inBackground ? 1000 : 200
        guard now - lastLevelSent >= every else { return }
        lastLevelSent = now
        delegate?.segmentRecorder(level: min(max(rms, 0), 1))
    }

    private func remember(_ buffer: AVAudioPCMBuffer) {
        preroll.append(buffer)
        var held = preroll.reduce(0.0) { $0 + Double($1.frameLength) / PcmAacEncoder.sampleRate * 1000 }
        while held > AudioSegmentRecorder.prerollMs, preroll.count > 1 {
            held -= Double(preroll.removeFirst().frameLength) / PcmAacEncoder.sampleRate * 1000
        }
    }

    // MARK: - Segments

    private func currentAudioMs() -> Double {
        return Double(currentFrames) / PcmAacEncoder.sampleRate * 1000
    }

    private func openSegment(at startWall: Double) -> Bool {
        guard let folder = try? requireIndex().folder else { return false }
        let name = "seg-\(Int64(startWall)).aac"
        let url = folder.appendingPathComponent(name)
        FileManager.default.createFile(atPath: url.path, contents: nil)
        guard let opened = try? FileHandle(forWritingTo: url) else {
            failed(reason: "Recording could not be saved. The phone may be out of storage.")
            return false
        }
        handle = opened
        currentFile = name
        currentStartWall = startWall
        currentFrames = 0
        if let index = try? requireIndex() { index.markOpen(file: name, startWall: startWall) }
        return true
    }

    private func write(_ buffer: AVAudioPCMBuffer) {
        guard let encoder = encoder, let handle = handle else { return }
        let data = encoder.encode(buffer)
        currentFrames += Int64(buffer.frameLength)
        guard !data.isEmpty else { return }
        do {
            try handle.write(contentsOf: data)
        } catch {
            failed(reason: "Recording could not be saved. The phone may be out of storage.")
        }
    }

    /// Finishes the file being written and tells the web layer about it. Does nothing when no file is open.
    private func closeSegment(truncated: Bool = false) {
        guard let file = currentFile, let open = handle else { return }
        try? open.close()
        handle = nil
        currentFile = nil
        // Less than one AAC packet of audio can still be inside the converter. It belongs to the file just
        // closed, not to the next one, and a twentieth of a second is not worth carrying across.
        encoder?.reset()

        let audioMs = currentAudioMs()
        let endWall = max(currentStartWall + audioMs, lastAliveWall)
        currentFrames = 0
        guard let entry = index?.close(file: file, endWall: endWall, audioMs: audioMs, truncated: truncated) else { return }
        delegate?.segmentRecorder(didClose: payload(entry))
    }

    /// Something went wrong with the microphone or the file. Try again, and give up if it keeps happening.
    private func failed(reason: String) {
        guard state == .recording else { return }
        if tooManyRestarts() {
            enterInterrupted(reason: reason)
            return
        }
        stopEngine()
        closeSegment()
        do {
            try activateSession()
            try startEngine()
        } catch {
            enterInterrupted(reason: reason)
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
        stopEngine()
        closeSegment()
        stopHealthTimer()
        state = .interrupted
        delegate?.segmentRecorder(interruptedBecause: reason)
    }

    /// Right after a call ends the microphone can still be busy for a moment, so try a few times.
    private func tryAutoResume(attempt: Int = 0) {
        guard state == .interrupted else { return }
        do {
            try activateSession()
            try startEngine()
            state = .recording
            startHealthTimer()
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
            // A headset was unplugged or a Bluetooth microphone connected. The engine has to be rebuilt around
            // the new input, and a fresh file keeps each file to one input.
            queue.asyncAfter(deadline: .now() + 0.5) { [weak self] in
                self?.failed(reason: "The microphone changed and recording could not continue. Open Longhand and tap Resume.")
            }
        default:
            break
        }
    }

    /// iOS restarted its audio system (rare). Every audio object we hold is now useless and must be rebuilt.
    private func handleMediaServicesReset() {
        let wasRecording = state == .recording
        stopEngine()
        closeSegment(truncated: true)
        guard wasRecording else { return }
        do {
            try activateSession()
            try startEngine()
        } catch {
            stopHealthTimer()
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
            self?.queue.async { self?.inBackground = true }
        })
        observers.append(center.addObserver(forName: UIApplication.willEnterForegroundNotification, object: nil, queue: nil) { [weak self] _ in
            self?.queue.async { self?.inBackground = false }
        })
        observers.append(center.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: nil) { [weak self] _ in
            self?.queue.async { self?.appBecameActive() }
        })
    }

    // MARK: - Health

    /// The tap is the real heartbeat: while audio arrives, lastAliveWall moves. This only notices when it stops.
    private func startHealthTimer() {
        stopHealthTimer()
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + 2, repeating: 2, leeway: .milliseconds(500))
        timer.setEventHandler { [weak self] in self?.healthTick() }
        timer.resume()
        healthTimer = timer
    }

    private func stopHealthTimer() {
        healthTimer?.cancel()
        healthTimer = nil
    }

    private func healthTick() {
        guard state == .recording else { return }
        let silentFor = AudioSegmentRecorder.nowMs() - lastAliveWall
        // No audio at all for several seconds means the engine has stopped without telling us. A real
        // interruption announces itself within two seconds, so this only catches the silent failures.
        if silentFor > 6000 || !engine.isRunning {
            failed(reason: "Recording stopped because the microphone became unavailable. Open Longhand and tap Resume.")
        }
    }
}
