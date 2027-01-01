package app.longhand.recorderbridge

import android.Manifest
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.core.content.ContextCompat
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback

/**
 * The bridge between Longhand's web layer and the native recorder.
 *
 * JS name: RecorderBridge. Methods and events are listed in CONTRACT.md ("Native module"). This class only
 * translates calls and events; the recording logic lives in RecordingService.
 *
 * Capacitor runs plugin methods on a background thread. The service and the segment list belong to the main
 * thread, so every method posts there first.
 */
@CapacitorPlugin(
    name = "RecorderBridge",
    permissions = [
        Permission(alias = "microphone", strings = [Manifest.permission.RECORD_AUDIO]),
        Permission(alias = "notifications", strings = [Manifest.permission.POST_NOTIFICATIONS])
    ]
)
class RecorderBridgePlugin : Plugin(), RecordingService.Listener {

    private val main = Handler(Looper.getMainLooper())
    private var pendingStart: PluginCall? = null
    private var askedForNotifications = false

    override fun load() {
        RecordingService.listener = this
        RecordingService.showLevels = true
    }

    override fun handleOnResume() {
        RecordingService.showLevels = true
        main.post { RecordingService.instance?.refreshLevels() }
    }

    override fun handleOnPause() {
        RecordingService.showLevels = false
    }

    override fun handleOnDestroy() {
        // The page is gone but the service may keep recording. Files pile up in the segment list and are
        // collected the next time the app opens.
        if (RecordingService.listener === this) RecordingService.listener = null
    }

    // ---------- methods called from JavaScript ----------

    @PluginMethod
    fun start(call: PluginCall) {
        val wanted = ArrayList<String>()
        if (getPermissionState("microphone") != PermissionState.GRANTED) wanted.add("microphone")
        // The notification permission is asked once and is not required: without it Android still records,
        // it just hides the "Longhand is recording" notification.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !askedForNotifications &&
            getPermissionState("notifications") != PermissionState.GRANTED
        ) {
            wanted.add("notifications")
        }
        if (wanted.isNotEmpty()) {
            askedForNotifications = true
            requestPermissionForAliases(wanted.toTypedArray(), call, "permissionsAnswered")
            return
        }
        launch(call)
    }

    @PermissionCallback
    fun permissionsAnswered(call: PluginCall) {
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            call.reject(
                "Longhand is not allowed to use the microphone. Open Settings, choose Apps, then Longhand, then Permissions, and allow Microphone.",
                "PERMISSION_DENIED"
            )
            return
        }
        launch(call)
    }

    private fun launch(call: PluginCall) {
        val bitrate = call.getInt("bitrate", 24000) ?: 24000
        val segmentSeconds = call.getInt("segmentSeconds", 300) ?: 300
        val skipSilence = call.getBoolean("skipSilence", false) ?: false
        main.post {
            val running = RecordingService.instance
            if (running != null && running.state != RecordingService.State.IDLE) {
                call.reject("A recording is already running.", "ALREADY_RECORDING")
                return@post
            }
            pendingStart = call
            val intent = Intent(context, RecordingService::class.java)
                .setAction(RecordingService.ACTION_START)
                .putExtra(RecordingService.EXTRA_BITRATE, bitrate)
                .putExtra(RecordingService.EXTRA_SEGMENT_SECONDS, segmentSeconds)
                .putExtra(RecordingService.EXTRA_SKIP_SILENCE, skipSilence)
            try {
                ContextCompat.startForegroundService(context, intent)
            } catch (e: Exception) {
                pendingStart = null
                call.reject(
                    "Android did not allow recording to start. Open Longhand, keep it on screen, and try again.",
                    "START_BLOCKED"
                )
            }
        }
    }

    @PluginMethod
    fun pause(call: PluginCall) {
        main.post {
            RecordingService.instance?.pauseRecording()
            call.resolve()
        }
    }

    @PluginMethod
    fun resume(call: PluginCall) {
        main.post {
            val service = RecordingService.instance
            val problem = if (service == null) "There is no recording to resume." else service.resumeRecording()
            if (problem == null) call.resolve() else call.reject(problem, "MIC_BUSY")
        }
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        main.post {
            // The web layer asked, so it does not need a 'stopped' event back.
            RecordingService.instance?.stopRecording(notify = false)
            call.resolve()
        }
    }

    @PluginMethod
    fun getStatus(call: PluginCall) {
        main.post {
            val service = RecordingService.instance
            val state = service?.state ?: RecordingService.State.IDLE
            val running = service != null && state != RecordingService.State.IDLE
            val startedAt = if (running) service!!.startedAt else 0L
            val result = JSObject()
            result.put("state", state.js)
            result.put("elapsedMs", if (running) maxOf(0L, System.currentTimeMillis() - startedAt) else 0L)
            result.put("startedAt", startedAt)
            call.resolve(result)
        }
    }

    @PluginMethod
    fun listSegments(call: PluginCall) {
        main.post {
            val store = SegmentStore.get(context)
            store.recoverLeftovers(RecordingService.instance?.openFile)
            val list = JSArray()
            for (entry in store.finished()) list.put(toJs(store, entry))
            val result = JSObject()
            result.put("segments", list)
            call.resolve(result)
        }
    }

    @PluginMethod
    fun deleteSegment(call: PluginCall) {
        val uri = call.getString("uri")
        if (uri.isNullOrEmpty()) {
            call.reject("deleteSegment needs the uri of the file to delete.", "BAD_ARGUMENT")
            return
        }
        main.post {
            // Only the file name is used, so a crafted path can never delete anything outside the recordings folder.
            val name = uri.substringAfterLast('/')
            if (name.endsWith(".aac") && name != RecordingService.instance?.openFile) {
                SegmentStore.get(context).remove(name)
            }
            call.resolve()
        }
    }

    private fun toJs(store: SegmentStore, entry: SegmentStore.Entry): JSObject {
        val o = JSObject()
        o.put("uri", store.uriFor(entry))
        o.put("startWall", entry.startWall)
        o.put("endWall", entry.endWall)
        o.put("audioMs", entry.audioMs)
        o.put("bytes", entry.bytes)
        o.put("mime", "audio/aac")
        o.put("truncated", entry.truncated)
        return o
    }

    // ---------- events from the service, sent on to JavaScript ----------

    override fun onStarted(startedAt: Long) {
        val call = pendingStart ?: return
        pendingStart = null
        val result = JSObject()
        result.put("startedAt", startedAt)
        call.resolve(result)
    }

    override fun onStartFailed(code: String, message: String) {
        val call = pendingStart ?: return
        pendingStart = null
        call.reject(message, code)
    }

    override fun onSegmentClosed(entry: SegmentStore.Entry) {
        notifyListeners("segmentClosed", toJs(SegmentStore.get(context), entry))
    }

    override fun onInterrupted(reason: String) {
        val data = JSObject()
        data.put("reason", reason)
        notifyListeners("interrupted", data)
    }

    override fun onResumed() {
        notifyListeners("resumed", JSObject())
    }

    override fun onLevel(rms: Double) {
        val data = JSObject()
        data.put("rms", rms)
        notifyListeners("level", data)
    }

    /** The person tapped Stop on the notification. */
    override fun onStopped() {
        notifyListeners("stopped", JSObject())
    }
}
