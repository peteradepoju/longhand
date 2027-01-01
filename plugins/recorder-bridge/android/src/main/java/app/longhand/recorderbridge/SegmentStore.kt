package app.longhand.recorderbridge

import android.content.Context
import android.net.Uri
import java.io.File
import org.json.JSONArray
import org.json.JSONObject

/**
 * A small JSON list of the audio files that the web layer has not collected yet.
 *
 * Why it exists: the web view can be gone (the app swiped away, or the page reloaded) while the recording
 * service keeps running, and the whole process can be killed. The files are the recording; this index is how
 * they are found again with the right clock times.
 *
 * Not thread safe: every call must come from the main thread (the service and the plugin both post there).
 */
class SegmentStore private constructor(val folder: File) {

    data class Entry(
        val file: String,        // file name only
        val startWall: Long,     // wall-clock milliseconds of the first audio in the file
        var endWall: Long,
        var audioMs: Long,
        var bytes: Long,
        var open: Boolean,       // true while the recorder is still writing this file
        var truncated: Boolean   // true when the file was closed by us after a crash, not by the recorder
    )

    private val indexFile = File(folder, "index.json")
    private val entries = mutableListOf<Entry>()

    init {
        folder.mkdirs()
        load()
    }

    private fun load() {
        entries.clear()
        try {
            if (!indexFile.exists()) return
            val arr = JSONArray(indexFile.readText())
            for (i in 0 until arr.length()) {
                val o = arr.getJSONObject(i)
                entries.add(
                    Entry(
                        file = o.getString("file"),
                        startWall = o.getLong("startWall"),
                        endWall = o.optLong("endWall", o.getLong("startWall")),
                        audioMs = o.optLong("audioMs", 0),
                        bytes = o.optLong("bytes", 0),
                        open = o.optBoolean("open", false),
                        truncated = o.optBoolean("truncated", false)
                    )
                )
            }
        } catch (e: Exception) {
            // A damaged index is not fatal: recoverLeftovers() rebuilds it from the files themselves.
            entries.clear()
        }
    }

    private fun save() {
        try {
            val arr = JSONArray()
            for (e in entries) {
                arr.put(
                    JSONObject()
                        .put("file", e.file)
                        .put("startWall", e.startWall)
                        .put("endWall", e.endWall)
                        .put("audioMs", e.audioMs)
                        .put("bytes", e.bytes)
                        .put("open", e.open)
                        .put("truncated", e.truncated)
                )
            }
            // Write beside the index and rename, so a crash in the middle leaves the previous index intact.
            val tmp = File(folder, "index.json.tmp")
            tmp.writeText(arr.toString())
            if (!tmp.renameTo(indexFile)) {
                indexFile.writeText(arr.toString())
                tmp.delete()
            }
        } catch (e: Exception) {
            // Nothing useful to do here; the audio files are still on disk and can be adopted later.
        }
    }

    fun fileFor(name: String): File = File(folder, name)

    fun uriFor(entry: Entry): String = Uri.fromFile(fileFor(entry.file)).toString()

    /** Called when a new file starts. Written to disk at once so a crash can still find the file. */
    fun markOpen(file: String, startWall: Long) {
        entries.add(Entry(file, startWall, startWall, 0, 0, open = true, truncated = false))
        save()
    }

    /**
     * Called when the recorder has finished a file. Returns null when the file was too small to keep.
     *
     * encodedMs is the audio actually written. Pass it whenever it is known, because with silence skipping on
     * a file covers more wall-clock time than it holds audio, and the difference is the whole point.
     */
    fun close(file: String, endWall: Long, truncated: Boolean = false, encodedMs: Long? = null): Entry? {
        val entry = entries.firstOrNull { it.file == file } ?: return null
        val bytes = fileFor(file).length()
        val audioMs = encodedMs ?: (endWall - entry.startWall)
        if (bytes < MINIMUM_BYTES || audioMs < 100) {
            remove(file)
            return null
        }
        entry.endWall = endWall
        entry.audioMs = audioMs
        entry.bytes = bytes
        entry.open = false
        entry.truncated = truncated
        save()
        return entry
    }

    /**
     * Finishes files that were still being written when the process was killed, and adopts audio files that are
     * in the folder but not in the index. ADTS AAC has no header to finalise, so a cut-off file still plays.
     */
    fun recoverLeftovers(currentFile: String?) {
        var changed = false

        val iter = entries.iterator()
        while (iter.hasNext()) {
            val e = iter.next()
            if (!e.open || e.file == currentFile) continue
            val f = fileFor(e.file)
            if (f.length() < MINIMUM_BYTES) {
                f.delete()
                iter.remove()
            } else {
                val end = maxOf(f.lastModified(), e.startWall)
                e.endWall = end
                e.audioMs = end - e.startWall
                e.bytes = f.length()
                e.open = false
                e.truncated = true
            }
            changed = true
        }

        // A finished entry whose file has gone can never be collected. Forget it, or the web layer would keep
        // asking for it for ever.
        if (entries.removeAll { !it.open && !fileFor(it.file).exists() }) changed = true

        val known = entries.map { it.file }.toSet()
        val files = folder.listFiles() ?: emptyArray()
        for (f in files) {
            val name = f.name
            if (!name.endsWith(".aac") || name in known || name == currentFile) continue
            // File names are "seg-<start milliseconds>.aac", which gives the start time back without the index.
            val start = name.removePrefix("seg-").removeSuffix(".aac").toLongOrNull()
            if (start == null || f.length() < MINIMUM_BYTES) {
                f.delete()
                continue
            }
            val end = maxOf(f.lastModified(), start)
            entries.add(Entry(name, start, end, end - start, f.length(), open = false, truncated = true))
            changed = true
        }

        if (changed) save()
    }

    /** Finished files waiting to be collected, oldest first. */
    fun finished(): List<Entry> = entries.filter { !it.open }.sortedBy { it.startWall }

    fun remove(file: String) {
        fileFor(file).delete()
        entries.removeAll { it.file == file }
        save()
    }

    companion object {
        /** Files shorter than this hold no useful speech (a start followed at once by a stop). */
        private const val MINIMUM_BYTES = 256L

        @Volatile
        private var shared: SegmentStore? = null

        /** One store per process, so the service and the plugin always see the same list. */
        fun get(context: Context): SegmentStore {
            return shared ?: synchronized(this) {
                shared ?: SegmentStore(File(context.applicationContext.filesDir, "recordings")).also { shared = it }
            }
        }
    }
}
