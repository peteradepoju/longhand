package app.longhand.recorderbridge

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.media.AudioManager
import android.media.AudioRecordingConfiguration
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import androidx.annotation.RequiresApi
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat

/**
 * Records speech for many hours as a chain of small, standalone AAC files, with the screen off.
 *
 * Why a foreground service: Android stops microphone access for apps that are not visible unless a foreground
 * service of type "microphone" is running and showing its notification. The service also holds a partial wake
 * lock so the processor does not sleep while recording.
 *
 * Why a chain of files: each file is a few minutes long, can be handed to the web layer and deleted while the
 * recording carries on, and a crash costs at most the file being written. The files are ADTS AAC, which has no
 * header to finalise, so even a cut-off file still plays. A pause always closes the current file and a resume
 * opens a new one, so the audio inside one file is continuous.
 *
 * The microphone itself is handled by PcmAacRecorder, which reads PCM and encodes it, rather than by
 * MediaRecorder. That is what makes skipping silence possible: the microphone stays open while the encoder is
 * fed only when someone is speaking. A skipped silence simply ends one file and the next one begins when
 * speech returns, so the gap shows up as a gap between two files.
 *
 * Everything here runs on the main thread.
 */
class RecordingService : Service() {

    enum class State(val js: String) {
        IDLE("idle"), RECORDING("recording"), PAUSED("paused"), INTERRUPTED("interrupted")
    }

    /** Implemented by the plugin. Called on the main thread. */
    interface Listener {
        fun onStarted(startedAt: Long)
        fun onStartFailed(code: String, message: String)
        fun onSegmentClosed(entry: SegmentStore.Entry)
        fun onInterrupted(reason: String)
        fun onResumed()
        fun onLevel(rms: Double)
        fun onStopped()
    }

    private val handler = Handler(Looper.getMainLooper())
    private lateinit var store: SegmentStore

    private var capture: PcmAacRecorder? = null
    private var recordingCallback: AudioManager.AudioRecordingCallback? = null
    private var currentFile: String? = null
    private var currentStartWall = 0L
    private var bitrate = 24000
    private var segmentMs = 300_000L
    private var skipSilence = false
    private var wakeLock: PowerManager.WakeLock? = null
    private val restartTimes = ArrayList<Long>()

    /** True while Android feeds us silence because a call or another app has the microphone. */
    private var silenced = false

    var state = State.IDLE
        private set
    var startedAt = 0L
        private set
    val openFile: String?
        get() = currentFile

    // ---------- service lifecycle ----------

    override fun onCreate() {
        super.onCreate()
        instance = this
        store = SegmentStore.get(this)
        createChannel()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        if (intent != null && action == ACTION_START) {
            handleStart(intent)
        } else if (action == ACTION_STOP) {
            stopRecording(notify = true)   // the Stop button on the notification
        } else if (state == State.IDLE) {
            stopSelf()
        }
        // If Android kills the process, do not restart: the microphone may not be opened from the background.
        // The audio written so far is picked up the next time the app opens.
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        stopCapture()
        handler.removeCallbacksAndMessages(null)
        releaseWakeLock()
        state = State.IDLE
        if (instance === this) instance = null
        super.onDestroy()
    }

    private fun handleStart(intent: Intent) {
        // Android requires the notification within a few seconds of startForegroundService, whatever happens next.
        try {
            val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0
            ServiceCompat.startForeground(this, NOTIFICATION_ID, buildNotification(State.RECORDING), type)
        } catch (e: Exception) {
            listener?.onStartFailed(
                "START_BLOCKED",
                "Android did not allow recording to start. Open Longhand, keep it on screen, and try again."
            )
            if (state == State.IDLE) stopSelf()
            return
        }
        if (state != State.IDLE) {
            updateNotification()   // put back the text for the state we are really in
            listener?.onStartFailed("ALREADY_RECORDING", "A recording is already running.")
            return
        }

        // Below 8 kbps AAC is not intelligible, and above 64 kbps there is nothing to gain for 16 kHz speech.
        bitrate = intent.getIntExtra(EXTRA_BITRATE, 24000).coerceIn(8000, 64000)
        // Never rotate faster than every 10 seconds: each rotation costs a few milliseconds of audio.
        segmentMs = intent.getIntExtra(EXTRA_SEGMENT_SECONDS, 300).coerceAtLeast(10) * 1000L
        skipSilence = intent.getBooleanExtra(EXTRA_SKIP_SILENCE, false)
        restartTimes.clear()
        silenced = false

        if (!startCapture()) {
            listener?.onStartFailed(
                "MIC_BUSY",
                "The microphone could not be started. Another app or a phone call may be using it."
            )
            shutDown()
            return
        }
        state = State.RECORDING
        startedAt = System.currentTimeMillis()
        acquireWakeLock()
        watchForSilencing()
        listener?.onStarted(startedAt)
    }

    // ---------- controls used by the plugin ----------

    fun pauseRecording() {
        if (state != State.RECORDING) return
        stopCapture()
        stopWatchingForSilencing()
        releaseWakeLock()
        state = State.PAUSED
        updateNotification()
    }

    /** Returns null on success, or a plain-English reason when recording could not resume. */
    fun resumeRecording(): String? {
        when (state) {
            State.RECORDING -> return null
            State.IDLE -> return "There is no recording to resume."
            State.INTERRUPTED ->
                // The recorder is still running but Android is feeding it silence. Nothing we do can take the
                // microphone back; it returns by itself.
                if (capture?.isRunning == true) {
                    return "The microphone is still in use by a call or another app. Recording carries on by itself when it is free."
                }
            State.PAUSED -> Unit
        }
        val wasInterrupted = state == State.INTERRUPTED
        if (!startCapture()) {
            return "The microphone could not be started. Another app or a phone call may be using it."
        }
        state = State.RECORDING
        silenced = false
        acquireWakeLock()
        watchForSilencing()
        updateNotification()
        if (wasInterrupted) listener?.onResumed()
        return null
    }

    /** notify is true when the stop did not come from the web layer, so the web layer has to be told. */
    fun stopRecording(notify: Boolean) {
        val wasActive = state != State.IDLE
        stopCapture()
        stopWatchingForSilencing()
        state = State.IDLE
        if (wasActive && notify) listener?.onStopped()
        shutDown()
    }

    fun refreshLevels() { /* levels come from the capture thread; showLevels gates them */ }

    private fun shutDown() {
        handler.removeCallbacksAndMessages(null)
        releaseWakeLock()
        state = State.IDLE
        silenced = false
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    // ---------- capture ----------

    /**
     * Opens the microphone and starts encoding. The recorder asks for each file as it needs one and hands it
     * back when it is finished, which is also how a skipped silence reaches the web layer: the file simply
     * ends, and the next one starts later.
     */
    private fun startCapture(): Boolean {
        if (capture?.isRunning == true) return true
        val recorder = PcmAacRecorder(bitrate, segmentMs, skipSilence, sink)
        if (!recorder.start()) return false
        capture = recorder
        return true
    }

    private fun stopCapture() {
        val recorder = capture ?: return
        capture = null
        recorder.stop()
    }

    /**
     * Called from the capture thread. Everything that touches the store, the state or the listener is posted
     * to the main thread, except openNextFile, which the recorder waits on and which only creates a file.
     */
    private val sink = object : PcmAacRecorder.Sink {
        override fun openNextFile(startWall: Long): java.io.File? {
            val name = "seg-$startWall.aac"
            val file = store.fileFor(name)
            return try {
                file.parentFile?.mkdirs()
                currentFile = name
                currentStartWall = startWall
                handler.post { store.markOpen(name, startWall) }
                file
            } catch (e: Exception) {
                null
            }
        }

        override fun closeFile(file: java.io.File, startWall: Long, endWall: Long, audioMs: Long) {
            val name = file.name
            handler.post {
                if (currentFile == name) currentFile = null
                // markOpen was posted before this, so the entry is there by now.
                val entry = store.close(name, endWall, truncated = false, encodedMs = audioMs)
                if (entry != null) listener?.onSegmentClosed(entry)
            }
        }

        override fun onLevel(rms: Double) {
            if (!showLevels) return
            handler.post { if (state == State.RECORDING && showLevels) listener?.onLevel(rms) }
        }

        override fun onFailure(message: String) {
            handler.post { onCaptureFailed(message) }
        }
    }

    /** The capture thread has stopped on its own. Try once to start again, then give up and say so. */
    private fun onCaptureFailed(message: String) {
        if (state != State.RECORDING) return
        capture = null
        val now = System.currentTimeMillis()
        restartTimes.removeAll { now - it > 30_000 }
        restartTimes.add(now)
        if (restartTimes.size > 3 || !startCapture()) {
            enterInterrupted(message)
        }
    }

    private fun enterInterrupted(reason: String) {
        stopCapture()
        handler.removeCallbacks(silencePoll)
        silenced = false
        state = State.INTERRUPTED
        updateNotification()
        listener?.onInterrupted(reason)
    }

    // ---------- microphone taken by a call or another app (Android 10 and later) ----------

    /**
     * During a phone call Android does not stop us: it quietly feeds silence. This callback is how we find out,
     * so the transcript can show an honest gap instead of an unexplained silence. It watches the app's own
     * recording, whichever file is being written at the time.
     */
    private fun watchForSilencing() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || recordingCallback != null) return
        registerSilenceCallback()
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private fun registerSilenceCallback() {
        val manager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        val callback = object : AudioManager.AudioRecordingCallback() {
            override fun onRecordingConfigChanged(configs: List<AudioRecordingConfiguration>) {
                val nowSilenced = configs.any { it.isClientSilenced }
                handler.post { onSilencedChanged(nowSilenced) }
            }
        }
        try {
            manager.registerAudioRecordingCallback(callback, handler)
            recordingCallback = callback
        } catch (e: Exception) {
            recordingCallback = null
        }
    }

    private fun stopWatchingForSilencing() {
        val callback = recordingCallback ?: return
        recordingCallback = null
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
        val manager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        try { manager.unregisterAudioRecordingCallback(callback) } catch (ignored: Exception) { }
    }

    private fun onSilencedChanged(nowSilenced: Boolean) {
        if (nowSilenced == silenced) return
        if (nowSilenced && state == State.RECORDING) {
            silenced = true
            state = State.INTERRUPTED
            updateNotification()
            listener?.onInterrupted("A phone call or another app is using the microphone. Recording carries on by itself when it is free.")
            handler.postDelayed(silencePoll, SILENCE_POLL_MS)
        } else if (!nowSilenced && silenced && state == State.INTERRUPTED) {
            silenced = false
            handler.removeCallbacks(silencePoll)
            // The capture thread never stopped: Android was feeding it silence, which it skipped or recorded
            // like any other quiet. Nothing to restart, only the state to put back.
            state = State.RECORDING
            updateNotification()
            listener?.onResumed()
        }
    }

    /**
     * A safety net for the callback above, which is not guaranteed to fire again when nothing else changes.
     */
    @RequiresApi(Build.VERSION_CODES.Q)
    private fun stillSilenced(): Boolean {
        val manager = getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return true
        return try {
            manager.activeRecordingConfigurations.any { it.isClientSilenced }
        } catch (e: Exception) {
            true
        }
    }

    private val silencePoll = object : Runnable {
        override fun run() {
            if (!silenced || Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
            if (stillSilenced()) handler.postDelayed(this, SILENCE_POLL_MS) else onSilencedChanged(false)
        }
    }


    // ---------- wake lock and notification ----------

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        val power = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Longhand:recording").apply {
            setReferenceCounted(false)
            // A ceiling, so a bug can never keep the phone awake for ever. Longer than any recording day.
            acquire(24 * 60 * 60 * 1000L)
        }
    }

    private fun releaseWakeLock() {
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (ignored: Exception) { }
        wakeLock = null
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        // Low importance: always visible while recording, but never makes a sound that would end up in the audio.
        val channel = NotificationChannel(CHANNEL_ID, "Recording", NotificationManager.IMPORTANCE_LOW)
        channel.description = "Shown while Longhand is recording"
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(forState: State): Notification {
        val immutable = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val launch = packageManager.getLaunchIntentForPackage(packageName)
        val open = if (launch != null) PendingIntent.getActivity(this, 0, launch, immutable) else null
        val stop = PendingIntent.getService(
            this, 1, Intent(this, RecordingService::class.java).setAction(ACTION_STOP), immutable
        )
        val text = when (forState) {
            State.PAUSED -> "Paused"
            State.INTERRUPTED -> "Waiting for the microphone"
            else -> "Recording"
        }
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_longhand_mic)
            .setContentTitle("Longhand")
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(open)
            .addAction(0, "Stop", stop)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build()
    }

    private fun updateNotification() {
        try {
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            manager.notify(NOTIFICATION_ID, buildNotification(state))
        } catch (ignored: Exception) { }
    }

    companion object {
        const val ACTION_START = "app.longhand.recorderbridge.START"
        const val ACTION_STOP = "app.longhand.recorderbridge.STOP"
        const val EXTRA_BITRATE = "bitrate"
        const val EXTRA_SEGMENT_SECONDS = "segmentSeconds"
        const val EXTRA_SKIP_SILENCE = "skipSilence"

        private const val CHANNEL_ID = "longhand_recording"
        private const val NOTIFICATION_ID = 4711
        private const val SILENCE_POLL_MS = 3000L

        /** The running service, or null. Only touched on the main thread. */
        @Volatile
        var instance: RecordingService? = null

        @Volatile
        var listener: Listener? = null

        /** False while the app is not on screen, so no meter updates are sent to a page nobody is looking at. */
        @Volatile
        var showLevels = true
    }
}
