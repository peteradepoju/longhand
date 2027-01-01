import AVFoundation
import Capacitor
import Foundation

/// The bridge between Longhand's web layer and the native recorder.
///
/// JS name: RecorderBridge. Methods and events are listed in CONTRACT.md ("Native module"). This class only
/// translates calls and events; the recording logic lives in AudioSegmentRecorder.
@objc(RecorderBridgePlugin)
public class RecorderBridgePlugin: CAPPlugin, CAPBridgedPlugin, AudioSegmentRecorderDelegate {
    public let identifier = "RecorderBridgePlugin"
    public let jsName = "RecorderBridge"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "start", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pause", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "resume", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listSegments", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "deleteSegment", returnType: CAPPluginReturnPromise)
    ]

    // One recorder for the life of the app. It outlives a reload of the web view, which is what lets a long
    // recording survive iOS discarding the page to save memory.
    private let engine = AudioSegmentRecorder()

    override public func load() {
        engine.delegate = self
    }

    // MARK: - Methods called from JavaScript

    @objc func start(_ call: CAPPluginCall) {
        let bitrate = call.getInt("bitrate") ?? 24000
        let segmentSeconds = call.getDouble("segmentSeconds") ?? 300
        let skipSilence = call.getBool("skipSilence") ?? false

        requestMicrophone { [weak self] granted in
            guard let self = self else { return }
            guard granted else {
                call.reject(
                    "Longhand is not allowed to use the microphone. Open the Settings app, choose Longhand, and turn on Microphone.",
                    "PERMISSION_DENIED")
                return
            }
            self.engine.start(bitrate: bitrate, segmentSeconds: segmentSeconds, skipSilence: skipSilence) { result in
                switch result {
                case .success(let startedAt):
                    call.resolve(["startedAt": startedAt])
                case .failure(let failure):
                    call.reject(failure.message, failure.code)
                }
            }
        }
    }

    @objc func pause(_ call: CAPPluginCall) {
        engine.pause { call.resolve() }
    }

    @objc func resume(_ call: CAPPluginCall) {
        engine.resume { failure in
            if let failure = failure {
                call.reject(failure.message, failure.code)
            } else {
                call.resolve()
            }
        }
    }

    @objc func stop(_ call: CAPPluginCall) {
        engine.stop { call.resolve() }
    }

    @objc func getStatus(_ call: CAPPluginCall) {
        engine.status { status in
            call.resolve(status)
        }
    }

    @objc func listSegments(_ call: CAPPluginCall) {
        engine.listSegments { segments in
            call.resolve(["segments": segments])
        }
    }

    @objc func deleteSegment(_ call: CAPPluginCall) {
        guard let uri = call.getString("uri"), !uri.isEmpty else {
            call.reject("deleteSegment needs the uri of the file to delete.", "BAD_ARGUMENT")
            return
        }
        engine.deleteSegment(uri: uri) { call.resolve() }
    }

    // MARK: - Permission

    /// Shows the system microphone prompt the first time; afterwards it answers at once with the stored choice.
    private func requestMicrophone(_ completion: @escaping (Bool) -> Void) {
        if #available(iOS 17.0, *) {
            AVAudioApplication.requestRecordPermission { granted in completion(granted) }
        } else {
            AVAudioSession.sharedInstance().requestRecordPermission { granted in completion(granted) }
        }
    }

    // MARK: - Events sent to JavaScript

    private func send(_ event: String, _ data: [String: Any]) {
        // The recorder calls back on its own queue; the bridge is main-thread territory.
        DispatchQueue.main.async { [weak self] in
            self?.notifyListeners(event, data: data)
        }
    }

    func segmentRecorder(didClose segment: [String: Any]) {
        send("segmentClosed", segment)
    }

    func segmentRecorder(interruptedBecause reason: String) {
        send("interrupted", ["reason": reason])
    }

    func segmentRecorderDidResume() {
        send("resumed", [:])
    }

    func segmentRecorder(level rms: Double) {
        send("level", ["rms": rms])
    }
}
