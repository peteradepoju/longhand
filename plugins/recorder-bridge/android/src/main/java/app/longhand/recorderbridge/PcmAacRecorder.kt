package app.longhand.recorderbridge

import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.MediaRecorder
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/**
 * Captures the microphone and writes ADTS AAC files, with the option to leave long silences out.
 *
 * Why this is not MediaRecorder. MediaRecorder opens the microphone and writes the file as one unit, so the
 * only way to stop writing is to let the microphone go, and then nothing is left to listen with: the recorder
 * cannot tell when speech comes back. Reading PCM from AudioRecord and encoding it with MediaCodec separates
 * the two. The microphone stays open for the whole recording while the encoder is fed only when someone is
 * speaking, which is what lets an all-day recording skip the quiet hours.
 *
 * One AudioRecord and one MediaCodec serve the whole recording. ADTS frames carry their own headers and do not
 * depend on each other, so moving to the next file is only a matter of pointing the writer at a new stream;
 * nothing has to be finalised, and a file cut off by a crash still plays.
 *
 * Everything here runs on its own thread. The callbacks are made on that thread, so whatever implements Sink
 * is responsible for hopping to the main thread.
 */
class PcmAacRecorder(
    private val bitrate: Int,
    private val segmentMs: Long,
    private val skipSilence: Boolean,
    private val sink: Sink
) {

    interface Sink {
        /** The next file to write into, or null to stop. Called before any audio is written to it. */
        fun openNextFile(startWall: Long): File?
        /** A finished file. audioMs is the audio actually encoded into it, which is not its wall-clock span. */
        fun closeFile(file: File, startWall: Long, endWall: Long, audioMs: Long)
        /** Loudness of the room, 0 to 1, about five times a second. Sent while silent as well as while writing. */
        fun onLevel(rms: Double)
        /** Recording cannot continue. Worded for the person using the app. */
        fun onFailure(message: String)
    }

    companion object {
        const val SAMPLE_RATE = 16000
        private const val CHUNK_SAMPLES = 320                    // 20 ms, the unit everything here works in
        private const val CHUNK_BYTES = CHUNK_SAMPLES * 2
        private const val LEVEL_EVERY = 10                       // chunks between level reports: about 5 a second

        // Voice detection, matching the browser's worklet: speech is a chunk louder than three times the room's
        // own noise, never below a floor, held for a moment so the gaps inside a sentence do not count.
        private const val MIN_THRESHOLD = 0.008
        private const val NOISE_RATIO = 3.0
        private const val NOISE_CAP = 0.02
        private const val HANGOVER_MS = 300L
        /** Shorter gaps are part of natural speech. The browser uses the same three seconds. */
        private const val SILENCE_MS = 3000L
        /** Kept ahead of the encoder so the first word after a silence is not clipped. */
        private const val PREROLL_MS = 400L
        private const val PREROLL_CHUNKS = (PREROLL_MS / 20).toInt()
    }

    @Volatile private var running = false
    private var thread: Thread? = null

    private var audio: AudioRecord? = null
    private var codec: MediaCodec? = null

    private var out: FileOutputStream? = null
    private var outFile: File? = null
    private var fileStartWall = 0L
    private var fileAudioMs = 0L

    /** Samples handed to the encoder for the current file; the honest length of its audio. */
    private var fileSamples = 0L

    private var noiseFloor = MIN_THRESHOLD
    private var hangoverUntil = 0L
    private var quietSince = 0L
    private var writing = false
    private val preroll = ArrayDeque<ByteArray>()
    private val adts = ByteArray(7)

    /** True once audio is flowing. Only meaningful after start() has returned. */
    val isRunning: Boolean get() = running

    /**
     * Opens the microphone and the encoder and begins. Returns false when the microphone or the encoder could
     * not be opened, in which case nothing has been started and no callback has been made.
     */
    fun start(): Boolean {
        val minBuffer = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        if (minBuffer <= 0) return false
        // Half a second of slack, so a busy moment on the main thread cannot drop audio.
        val bufferBytes = max(minBuffer, SAMPLE_RATE * 2 / 2)

        val record = try {
            AudioRecord(MediaRecorder.AudioSource.MIC, SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, bufferBytes)
        } catch (e: Exception) {
            return false
        }
        if (record.state != AudioRecord.STATE_INITIALIZED) {
            try { record.release() } catch (ignored: Exception) { }
            return false
        }

        val encoder = try { makeEncoder() } catch (e: Exception) {
            try { record.release() } catch (ignored: Exception) { }
            return false
        }
        if (encoder == null) {
            try { record.release() } catch (ignored: Exception) { }
            return false
        }

        try {
            record.startRecording()
        } catch (e: Exception) {
            try { record.release() } catch (ignored: Exception) { }
            releaseCodec(encoder)
            return false
        }
        if (record.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
            try { record.release() } catch (ignored: Exception) { }
            releaseCodec(encoder)
            return false
        }

        audio = record
        codec = encoder
        running = true
        val t = Thread({ loop() }, "longhand-capture")
        t.priority = Thread.MAX_PRIORITY
        thread = t
        t.start()
        return true
    }

    /** Stops, closes the open file and releases the microphone. Safe to call more than once. */
    fun stop() {
        running = false
        try { thread?.join(2000) } catch (ignored: InterruptedException) { }
        thread = null
    }

    /** The microphone is open and listening even while no file is being written. */
    fun isListening(): Boolean = running

    // ---------- the capture loop ----------

    private fun loop() {
        val pcm = ByteArray(CHUNK_BYTES)
        try {
            while (running) {
                val read = readFully(pcm)
                if (read < 0) {
                    fail("The microphone stopped working. Open Longhand and tap Resume.")
                    break
                }
                if (read < CHUNK_BYTES) continue

                val now = System.currentTimeMillis()
                val rms = rmsOf(pcm, CHUNK_BYTES)
                track(rms, now)
                maybeReportLevel(rms)

                if (!skipSilence) {
                    if (!writing && !openFile(now)) break
                    if (!encode(pcm)) break
                } else if (speaking(now)) {
                    if (!writing) {
                        // Hand over the moments just before speech was noticed, so no word starts clipped.
                        if (!openFile(now - prerollMs())) break
                        var ok = true
                        for (old in preroll) { if (!encode(old)) { ok = false; break } }
                        preroll.clear()
                        if (!ok) break
                    }
                    if (!encode(pcm)) break
                } else {
                    if (writing) closeFile(now)
                    remember(pcm)
                }

                if (writing && fileAudioMs >= segmentMs) {
                    closeFile(System.currentTimeMillis())
                    if (!openFile(System.currentTimeMillis())) break
                }
            }
        } catch (e: Exception) {
            fail("Recording stopped because of an audio error. The phone may be out of storage. Open Longhand and tap Resume.")
        } finally {
            if (writing) closeFile(System.currentTimeMillis())
            audio?.let { try { it.stop() } catch (ignored: Exception) { }; try { it.release() } catch (ignored: Exception) { } }
            audio = null
            codec?.let { releaseCodec(it) }
            codec = null
            running = false
        }
    }

    private fun readFully(into: ByteArray): Int {
        val rec = audio ?: return -1
        var got = 0
        while (got < into.size && running) {
            val n = rec.read(into, got, into.size - got)
            if (n < 0) return -1
            if (n == 0) return got
            got += n
        }
        return got
    }

    // ---------- loudness and voice detection ----------

    private fun rmsOf(bytes: ByteArray, length: Int): Double {
        var sum = 0.0
        var i = 0
        while (i + 1 < length) {
            val s = ((bytes[i + 1].toInt() shl 8) or (bytes[i].toInt() and 0xFF)).toShort().toInt()
            val v = s / 32768.0
            sum += v * v
            i += 2
        }
        val count = length / 2
        return if (count == 0) 0.0 else sqrt(sum / count)
    }

    /** Follows the room's own noise and decides whether this chunk is speech. */
    private fun track(rms: Double, now: Long) {
        noiseFloor = if (rms < noiseFloor) rms else min(NOISE_CAP, noiseFloor * 0.999 + rms * 0.001)
        val threshold = max(noiseFloor * NOISE_RATIO, MIN_THRESHOLD)
        if (rms >= threshold) {
            hangoverUntil = now + HANGOVER_MS
            quietSince = 0
        } else if (now >= hangoverUntil && quietSince == 0L) {
            quietSince = now
        }
    }

    /** False only once the room has been quiet for longer than a pause between sentences. */
    private fun speaking(now: Long): Boolean = quietSince == 0L || now - quietSince < SILENCE_MS

    private var sinceLevel = 0

    private fun maybeReportLevel(rms: Double) {
        sinceLevel++
        if (sinceLevel < LEVEL_EVERY) return
        sinceLevel = 0
        sink.onLevel(min(1.0, max(0.0, rms)))
    }

    private fun prerollMs(): Long = (preroll.size * 20).toLong()

    private fun remember(chunk: ByteArray) {
        preroll.addLast(chunk.copyOf())
        while (preroll.size > PREROLL_CHUNKS) preroll.removeFirst()
    }

    // ---------- files ----------

    private fun openFile(startWall: Long): Boolean {
        val file = sink.openNextFile(startWall)
        if (file == null) { running = false; return false }
        return try {
            out = FileOutputStream(file)
            outFile = file
            fileStartWall = startWall
            fileSamples = 0
            fileAudioMs = 0
            writing = true
            true
        } catch (e: Exception) {
            fail("Recording could not be saved. The phone may be out of storage.")
            false
        }
    }

    private fun closeFile(endWall: Long) {
        drain(endOfFile = true)
        val file = outFile
        val stream = out
        try { stream?.flush() } catch (ignored: Exception) { }
        try { stream?.close() } catch (ignored: Exception) { }
        out = null
        outFile = null
        writing = false
        if (file != null) sink.closeFile(file, fileStartWall, endWall, fileAudioMs)
    }

    // ---------- encoding ----------

    private fun makeEncoder(): MediaCodec? {
        val format = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, SAMPLE_RATE, 1)
        format.setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
        format.setInteger(MediaFormat.KEY_BIT_RATE, bitrate)
        format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, CHUNK_BYTES * 8)
        val c = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC) ?: return null
        c.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        c.start()
        return c
    }

    private fun releaseCodec(c: MediaCodec) {
        try { c.stop() } catch (ignored: Exception) { }
        try { c.release() } catch (ignored: Exception) { }
    }

    /** Feeds one chunk to the encoder and writes whatever comes out. False when recording cannot continue. */
    private fun encode(pcm: ByteArray): Boolean {
        val c = codec ?: return false
        val index = try { c.dequeueInputBuffer(20000L) } catch (e: Exception) { return false }
        if (index >= 0) {
            val buffer: ByteBuffer = c.getInputBuffer(index) ?: return false
            buffer.clear()
            buffer.put(pcm, 0, CHUNK_BYTES)
            val timeUs = fileSamples * 1_000_000L / SAMPLE_RATE
            c.queueInputBuffer(index, 0, CHUNK_BYTES, timeUs, 0)
            fileSamples += CHUNK_SAMPLES
            fileAudioMs = fileSamples * 1000L / SAMPLE_RATE
        }
        return drain(endOfFile = false)
    }

    /**
     * Writes encoded frames out. At the end of a file it waits briefly for what the encoder is still holding,
     * which is well under a tenth of a second of audio.
     */
    private fun drain(endOfFile: Boolean): Boolean {
        val c = codec ?: return false
        val info = MediaCodec.BufferInfo()
        val timeout = if (endOfFile) 20000L else 0L
        var idle = 0
        while (true) {
            val index = try { c.dequeueOutputBuffer(info, timeout) } catch (e: Exception) { return false }
            if (index == MediaCodec.INFO_TRY_AGAIN_LATER) {
                if (!endOfFile || idle++ >= 2) return true
                continue
            }
            if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) continue
            // Any other negative answer means there is nothing to take right now. (One of them, the old
            // "buffers changed" notice, has not been sent by Android since version 5.)
            if (index < 0) return true
            idle = 0
            // The first buffer is the encoder describing itself. ADTS carries that in every frame, so it is of
            // no use here and must not reach the file.
            if (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0 && info.size > 0) {
                val buffer = c.getOutputBuffer(index)
                if (buffer != null) {
                    buffer.position(info.offset)
                    buffer.limit(info.offset + info.size)
                    val frame = ByteArray(info.size)
                    buffer.get(frame)
                    writeFrame(frame)
                }
            }
            try { c.releaseOutputBuffer(index, false) } catch (ignored: Exception) { }
        }
    }

    private fun writeFrame(frame: ByteArray) {
        val stream = out ?: return
        fillAdts(adts, frame.size + 7)
        try {
            stream.write(adts)
            stream.write(frame)
        } catch (e: Exception) {
            fail("Recording could not be saved. The phone may be out of storage.")
        }
    }

    /**
     * The seven byte header in front of every AAC frame in an ADTS file: AAC-LC, 16 kHz, mono, no checksum.
     * length counts the header itself.
     */
    private fun fillAdts(header: ByteArray, length: Int) {
        val profile = 2          // AAC-LC
        val samplingIndex = 8    // 16000 Hz
        val channels = 1
        header[0] = 0xFF.toByte()
        header[1] = 0xF1.toByte()
        header[2] = (((profile - 1) shl 6) + (samplingIndex shl 2) + (channels shr 2)).toByte()
        header[3] = (((channels and 3) shl 6) + (length shr 11)).toByte()
        header[4] = ((length and 0x7FF) shr 3).toByte()
        header[5] = (((length and 7) shl 5) + 0x1F).toByte()
        header[6] = 0xFC.toByte()
    }

    private fun fail(message: String) {
        running = false
        sink.onFailure(message)
    }
}
