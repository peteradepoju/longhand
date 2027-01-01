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
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import androidx.annotation.RequiresApi
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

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

    private var recorder: MediaRecorder? = null
    private var recordingCallback: AudioManager.AudioRecordingCallback? = null
    private var currentFile: String? = null
    private var currentStartWall = 0L
    private var bitrate = 24000
    private var segmentMs = 300_000L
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
        closeSegment()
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
        restartTimes.clear()
        silenced = false

        if (!beginSegment()) {
            listener?.onStartFailed(
                "MIC_BUSY",
                "The microphone could not be started. Another app or a phone call may be using it."
            )
            shutDown()
            return
        }
        state = State.RECORDING
        startedAt = currentStartWall
        acquireWakeLock()
        scheduleRotation()
        scheduleLevels()
        listener?.onStarted(startedAt)
    }

    // ---------- controls used by the plugin ----------

    fun pauseRecording() {
        if (state != State.RECORDING) return
        closeSegment()
        handler.removeCallbacks(rotateRunnable)
        handler.removeCallbacks(levelRunnable)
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
                if (recorder != null) {
                    return "The microphone is still in use by a call or another app. Recording carries on by itself when it is free."
                }
            State.PAUSED -> Unit
        }
        val wasInterrupted = state == State.INTERRUPTED
        if (!beginSegment()) {
            return "The microphone could not be started. Another app or a phone call may be using it."
        }
        state = State.RECORDING
        silenced = false
        acquireWakeLock()
        scheduleRotation()
        scheduleLevels()
        updateNotification()
        if (wasInterrupted) listener?.onResumed()
        return null
    }

    /** notify is true when the stop did not come from the web layer, so the web layer has to be told. */
    fun stopRecording(notify: Boolean) {
        val wasActive = state != State.IDLE
        closeSegment()
        state = State.IDLE
        if (wasActive && notify) listener?.onStopped()
        shutDown()
    }

    fun refreshLevels() = scheduleLevels()

    private fun shutDown() {
        handler.removeCallbacksAndMessages(null)
        releaseWakeLock()
        state = State.IDLE
        silenced = false
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    // ---------- segments ----------

    @Suppress("DEPRECATION")
    private fun newRecorder(): MediaRecorder =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) MediaRecorder(this) else MediaRecorder()

    private fun beginSegment(): Boolean {
        val name = "seg-${System.currentTimeMillis()}.aac"
        val file = store.fileFor(name)
        val rec = newRecorder()
        try {
            rec.setAudioSource(MediaRecorder.AudioSource.MIC)
            rec.setOutputFormat(MediaRecorder.OutputFormat.AAC_ADTS)
            rec.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            rec.setAudioSamplingRate(16000)
            rec.setAudioChannels(1)
            rec.setAudioEncodingBitRate(bitrate)
            rec.setOutputFile(file.absolutePath)
            rec.setOnErrorListener { failed, _, _ ->
                handler.post {
                    if (failed === recorder) {
                        restartSegment("Recording stopped because of an audio error. The phone may be out of storage. Open Longhand and tap Resume.")
                    }
                }
            }
            rec.prepare()
            rec.start()
        } catch (e: Exception) {
            try { rec.release() } catch (ignored: Exception) { }
            file.delete()
            return false
        }
        recorder = rec
        currentFile = name
        currentStartWall = System.currentTimeMillis()
        store.markOpen(name, currentStartWall)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) watchForSilencing(rec)
        return true
    }

    /** Finishes the file being written and tells the web layer about it. Does nothing when no file is open. */
    private fun closeSegment() {
        val rec = recorder ?: return
        val name = currentFile ?: return
        val end = System.currentTimeMillis()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) stopWatchingForSilencing(rec)
        var cleanStop = true
        try {
            rec.stop()
        } catch (e: RuntimeException) {
            // Thrown when the recorder has produced nothing yet, or has already failed.
            cleanStop = false
        }
        try { rec.release() } catch (ignored: Exception) { }
        recorder = null
        currentFile = null
        val entry = store.close(name, end, truncated = !cleanStop) ?: return
        listener?.onSegmentClosed(entry)
    }

    private val rotateRunnable = Runnable { rotate() }

    private fun scheduleRotation() {
        handler.removeCallbacks(rotateRunnable)
        handler.postDelayed(rotateRunnable, segmentMs)
    }

    private fun rotate() {
        if (recorder == null) return
        closeSegment()
        if (beginSegment()) {
            scheduleRotation()
        } else {
            enterInterrupted("Recording stopped because the microphone could not be restarted. Open Longhand and tap Resume.")
        }
    }

    /** Used when something went wrong with the current file: close it and carry on in a new one. */
    private fun restartSegment(failureReason: String) {
        if (state != State.RECORDING && !(state == State.INTERRUPTED && recorder != null)) return
        // Stops a broken recorder from restarting in a tight loop (a full disk fails again at once).
        val now = System.currentTimeMillis()
        restartTimes.removeAll { now - it > 30_000 }
        restartTimes.add(now)
        if (restartTimes.size > 3) {
            enterInterrupted(failureReason)
            return
        }
        closeSegment()
        if (beginSegment()) scheduleRotation() else enterInterrupted(failureReason)
    }

    private fun enterInterrupted(reason: String) {
        closeSegment()
        handler.removeCallbacks(rotateRunnable)
        handler.removeCallbacks(levelRunnable)
        handler.removeCallbacks(silencePoll)
        silenced = false
        state = State.INTERRUPTED
        updateNotification()
        listener?.onInterrupted(reason)
    }

    // ---------- microphone taken by a call or another app (Android 10 and later) ----------

    @RequiresApi(Build.VERSION_CODES.Q)
    private fun watchForSilencing(rec: MediaRecorder) {
        // During a phone call Android does not stop us: it quietly feeds silence. This callback is how we find
        // out, so the transcript can show an honest gap instead of an unexplained silence.
        val callback = object : AudioManager.AudioRecordingCallback() {
            override fun onRecordingConfigChanged(configs: List<AudioRecordingConfiguration>) {
                val nowSilenced = configs.any { it.isClientSilenced }
                handler.post { if (rec === recorder) onSilencedChanged(nowSilenced) }
            }
        }
        try {
            rec.registerAudioRecordingCallback(ContextCompat.getMainExecutor(this), callback)
            recordingCallback = callback
        } catch (e: Exception) {
            recordingCallback = null
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private fun stopWatchingForSilencing(rec: MediaRecorder) {
        val callback = recordingCallback ?: return
        try { rec.unregisterAudioRecordingCallback(callback) } catch (ignored: Exception) { }
        recordingCallback = null
    }

    private fun onSilencedChanged(nowSilenced: Boolean) {
        if (nowSilenced == silenced) return
        if (nowSilenced && state == State.RECORDING) {
            silenced = true
            state = State.INTERRUPTED
            handler.removeCallbacks(levelRunnable)
            updateNotification()
            listener?.onInterrupted("A phone call or another app is using the microphone. Recording carries on by itself when it is free.")
            handler.postDelayed(silencePoll, SILENCE_POLL_MS)
        } else if (!nowSilenced && silenced && state == State.INTERRUPTED) {
            silenced = false
            handler.removeCallbacks(silencePoll)
            // Start a clean file, so the silent stretch ends with the old one.
            closeSegment()
            if (beginSegment()) {
                state = State.RECORDING
                scheduleRotation()
                scheduleLevels()
                updateNotification()
                listener?.onResumed()
            } else {
                enterInterrupted("Recording could not continue after the call. Open Longhand and tap Resume.")
            }
        }
    }

    /**
     * A safety net for the callback above: a new recorder (after a rotation) is not guaranteed a callback when
     * nothing changes, so while silenced we also ask every few seconds.
     */
    private val silencePoll = object : Runnable {
        override fun run() {
            val rec = recorder
            if (!silenced || rec == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
            val stillSilenced = try {
                rec.activeRecordingConfiguration?.isClientSilenced ?: true
            } catch (e: Exception) {
                true
            }
            if (stillSilenced) handler.postDelayed(this, SILENCE_POLL_MS) else onSilencedChanged(false)
        }
    }

    // ---------- level meter ----------

    private val levelRunnable = object : Runnable {
        override fun run() {
            val rec = recorder
            if (state != State.RECORDING || rec == null || !showLevels) return
            try {
                // maxAmplitude is the loudest sample since the last call (0 to 32767). Speech peaks sit roughly
                // three times above its average level, which is what the meter in the app expects.
                val peak = rec.maxAmplitude / 32767.0
                listener?.onLevel((peak / 3.0).coerceIn(0.0, 1.0))
            } catch (ignored: Exception) { }
            handler.postDelayed(this, LEVEL_MS)
        }
    }

    /** The meter only runs while someone can see it; over a twenty hour day that matters for the battery. */
    private fun scheduleLevels() {
        handler.removeCallbacks(levelRunnable)
        if (showLevels && state == State.RECORDING) handler.postDelayed(levelRunnable, LEVEL_MS)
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

        private const val CHANNEL_ID = "longhand_recording"
        private const val NOTIFICATION_ID = 4711
        private const val LEVEL_MS = 200L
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
