import AVFoundation
import Foundation

/// Turns 16 kHz mono PCM into ADTS AAC frames, the same bytes the Android side writes.
///
/// `AVAudioConverter` hands back packets with no container around them. ADTS puts a seven byte header in front
/// of every packet describing the audio, which is why a file of these frames needs nothing finalising and why
/// a recording cut off by a crash still plays.
final class PcmAacEncoder {

    static let sampleRate: Double = 16000
    /// AAC always works in packets of this many samples.
    private static let framesPerPacket: AVAudioFrameCount = 1024

    private let pcmFormat: AVAudioFormat
    private let converter: AVAudioConverter
    private var pending: [AVAudioPCMBuffer] = []

    /// Nil when the phone has no AAC encoder for these settings, which should not happen on a supported iPhone.
    init?(bitrate: Int, pcmFormat: AVAudioFormat) {
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC,
            AVSampleRateKey: PcmAacEncoder.sampleRate,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: bitrate
        ]
        guard let aacFormat = AVAudioFormat(settings: settings),
              let made = AVAudioConverter(from: pcmFormat, to: aacFormat) else { return nil }
        self.pcmFormat = pcmFormat
        self.converter = made
    }

    /// Takes one buffer of PCM and returns whatever complete AAC frames it completed, ready to write.
    func encode(_ buffer: AVAudioPCMBuffer) -> Data {
        pending.append(buffer)
        var out = Data()
        while let frame = pullPacket() {
            out.append(frame)
        }
        return out
    }

    /// Throws away PCM that has not filled a packet yet. Used when a file closes, so the tail of one file
    /// cannot appear at the head of the next.
    func reset() {
        pending.removeAll()
        converter.reset()
    }

    /// One AAC packet, wrapped in its ADTS header, or nil when there is not enough PCM yet.
    private func pullPacket() -> Data? {
        guard !pending.isEmpty else { return nil }
        guard queuedFrames() >= PcmAacEncoder.framesPerPacket else { return nil }

        let compressed = AVAudioCompressedBuffer(
            format: converter.outputFormat,
            packetCapacity: 1,
            maximumPacketSize: converter.maximumOutputPacketSize)

        var error: NSError?
        var ranDry = false
        let status = converter.convert(to: compressed, error: &error) { [weak self] _, outStatus in
            guard let self = self, !self.pending.isEmpty else {
                outStatus.pointee = .noDataNow
                ranDry = true
                return nil
            }
            outStatus.pointee = .haveData
            return self.pending.removeFirst()
        }

        guard status == .haveData, !ranDry || compressed.packetCount > 0 else { return nil }
        guard compressed.packetCount > 0, compressed.byteLength > 0 else { return nil }

        let bytes = UnsafeRawBufferPointer(start: compressed.data, count: Int(compressed.byteLength))
        var out = Data(capacity: Int(compressed.byteLength) + 7)

        // With one packet per buffer the descriptions are not needed, but honour them when they are there:
        // some encoders return several packets at once.
        if let descriptions = compressed.packetDescriptions, compressed.packetCount > 1 {
            for i in 0..<Int(compressed.packetCount) {
                let d = descriptions[i]
                let offset = Int(d.mStartOffset)
                let size = Int(d.mDataByteSize)
                guard offset >= 0, size > 0, offset + size <= bytes.count else { continue }
                out.append(contentsOf: PcmAacEncoder.adtsHeader(payload: size))
                out.append(contentsOf: bytes[offset..<(offset + size)])
            }
        } else {
            let size = Int(compressed.byteLength)
            out.append(contentsOf: PcmAacEncoder.adtsHeader(payload: size))
            out.append(contentsOf: bytes[0..<size])
        }
        return out.isEmpty ? nil : out
    }

    private func queuedFrames() -> AVAudioFrameCount {
        return pending.reduce(AVAudioFrameCount(0)) { $0 + $1.frameLength }
    }

    /// AAC-LC, 16 kHz, mono, no checksum. The length in the header counts the header itself.
    static func adtsHeader(payload: Int) -> [UInt8] {
        let length = payload + 7
        let profile = 2          // AAC-LC
        let samplingIndex = 8    // 16000 Hz
        let channels = 1
        return [
            0xFF,
            0xF1,
            UInt8(((profile - 1) << 6) + (samplingIndex << 2) + (channels >> 2)),
            UInt8((((channels & 3) << 6) + (length >> 11)) & 0xFF),
            UInt8((length & 0x7FF) >> 3),
            UInt8((((length & 7) << 5) + 0x1F) & 0xFF),
            0xFC
        ]
    }
}
