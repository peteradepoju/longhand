import Foundation

/// One audio file in the Recordings folder.
struct SegmentEntry: Codable {
    var file: String          // file name only: the app container path changes between app updates
    var startWall: Double     // wall-clock milliseconds of the first audio in the file
    var endWall: Double
    var audioMs: Double
    var bytes: Int
    var open: Bool            // true while the recorder is still writing this file
    var truncated: Bool       // true when the file was closed by us after a crash, not by the recorder
}

/// A small JSON list of the audio files that the web layer has not collected yet.
///
/// Why it exists: the web view can be asleep (locked screen) or can be thrown away by iOS while the recorder keeps
/// running, and the whole app can be killed. The files are the recording; this index is how we find them again
/// with the right clock times. Not thread safe: only the recorder's serial queue touches it.
final class SegmentIndex {
    let folder: URL
    private let indexURL: URL
    private var entries: [SegmentEntry] = []

    /// Files shorter than this hold no useful speech (a start followed at once by a stop).
    private let minimumBytes = 256

    init(folder: URL) throws {
        self.folder = folder
        self.indexURL = folder.appendingPathComponent("index.json")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: nil)
        load()
    }

    private func load() {
        guard let data = try? Data(contentsOf: indexURL),
              let list = try? JSONDecoder().decode([SegmentEntry].self, from: data) else {
            entries = []
            return
        }
        entries = list
    }

    private func save() {
        guard let data = try? JSONEncoder().encode(entries) else { return }
        // Atomic, so a crash in the middle of a write leaves the previous index intact.
        try? data.write(to: indexURL, options: .atomic)
    }

    private func fileSize(_ name: String) -> Int {
        let attrs = try? FileManager.default.attributesOfItem(atPath: folder.appendingPathComponent(name).path)
        return (attrs?[.size] as? NSNumber)?.intValue ?? 0
    }

    private func modifiedMs(_ name: String) -> Double? {
        let attrs = try? FileManager.default.attributesOfItem(atPath: folder.appendingPathComponent(name).path)
        guard let date = attrs?[.modificationDate] as? Date else { return nil }
        return date.timeIntervalSince1970 * 1000
    }

    /// Called when a new file starts. Written to disk at once so a crash can still find the file.
    func markOpen(file: String, startWall: Double) {
        entries.append(SegmentEntry(file: file, startWall: startWall, endWall: startWall, audioMs: 0,
                                    bytes: 0, open: true, truncated: false))
        save()
    }

    /// Called when the recorder has finished a file. Returns nil when the file was too small to keep.
    func close(file: String, endWall: Double, audioMs: Double, truncated: Bool = false) -> SegmentEntry? {
        guard let idx = entries.firstIndex(where: { $0.file == file }) else { return nil }
        let bytes = fileSize(file)
        if bytes < minimumBytes || audioMs < 100 {
            remove(file: file)
            return nil
        }
        entries[idx].endWall = endWall
        entries[idx].audioMs = audioMs
        entries[idx].bytes = bytes
        entries[idx].open = false
        entries[idx].truncated = truncated
        save()
        return entries[idx]
    }

    /// Finishes files that were still being written when the app was killed, and adopts audio files that are in
    /// the folder but not in the index. ADTS AAC has no header to finalise, so a cut-off file still plays.
    func recoverLeftovers(except currentFile: String?) {
        var changed = false

        for idx in entries.indices.reversed() where entries[idx].open && entries[idx].file != currentFile {
            let name = entries[idx].file
            let bytes = fileSize(name)
            if bytes < minimumBytes {
                try? FileManager.default.removeItem(at: folder.appendingPathComponent(name))
                entries.remove(at: idx)
            } else {
                let end = max(modifiedMs(name) ?? entries[idx].startWall, entries[idx].startWall)
                entries[idx].endWall = end
                entries[idx].audioMs = end - entries[idx].startWall
                entries[idx].bytes = bytes
                entries[idx].open = false
                entries[idx].truncated = true
            }
            changed = true
        }

        // A finished entry whose file has gone can never be collected. Forget it, or the web layer would keep
        // asking for it for ever.
        let countBefore = entries.count
        entries.removeAll { !$0.open && !FileManager.default.fileExists(atPath: folder.appendingPathComponent($0.file).path) }
        if entries.count != countBefore { changed = true }

        let known = Set(entries.map { $0.file })
        let names = (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []
        for name in names where name.hasSuffix(".aac") && !known.contains(name) && name != currentFile {
            let bytes = fileSize(name)
            // File names are "seg-<start milliseconds>.aac", which gives the start time back without the index.
            let stamp = name.dropFirst(4).dropLast(4)
            guard bytes >= minimumBytes, name.hasPrefix("seg-"), let start = Double(stamp) else {
                try? FileManager.default.removeItem(at: folder.appendingPathComponent(name))
                continue
            }
            let end = max(modifiedMs(name) ?? start, start)
            entries.append(SegmentEntry(file: name, startWall: start, endWall: end, audioMs: end - start,
                                        bytes: bytes, open: false, truncated: true))
            changed = true
        }

        if changed { save() }
    }

    /// Finished files waiting to be collected, oldest first.
    func finished() -> [SegmentEntry] {
        return entries.filter { !$0.open }.sorted { $0.startWall < $1.startWall }
    }

    func remove(file: String) {
        try? FileManager.default.removeItem(at: folder.appendingPathComponent(file))
        entries.removeAll { $0.file == file }
        save()
    }
}
