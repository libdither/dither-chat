package org.libdither.chat

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import org.json.JSONObject

/**
 * Runs while a call is live (the page says so through the bridge). A foreground service is what lets the WebView keep
 * the microphone, the peer connection and its timers with the screen off or the app in the background. The ongoing
 * notification hangs up, mutes and switches the audio route.
 *
 * Its types (docs/android.md, "The call service"): `phoneCall` from the start, which needs no runtime permission (MANAGE_OWN_CALLS
 * is granted at install), and `microphone` as well once the microphone is allowed. A page starts its call while it is
 * still asking for the microphone, and Android 14+ throws, killing the app, at a `microphone` service without it.
 */
class CallService : Service() {
    companion object {
        private const val TAG = "DitherCall"
        private const val ID = 2
        private const val HANGUP = "hangup"
        private const val MUTE = "mute"
        private const val ROUTE = "route"
        private var running: CallService? = null

        fun update(c: Context, state: JSONObject) {
            val active = state.optBoolean("active")
            val s = running
            try {
                when {
                    active && s != null -> s.apply(state)
                    active -> c.startForegroundService(Intent(c, CallService::class.java).putExtra("state", state.toString()))
                    else -> c.stopService(Intent(c, CallService::class.java))
                }
            } catch (e: Exception) {
                // Android refuses a foreground service started from the background (12+): the call goes on while the
                // app is open, and the page hears nothing different. Never a reason to take the app down.
                Log.w(TAG, "call service not started", e)
                Crashes.note(c, "/android/call-service", e)
            }
        }

        /** The microphone was allowed or refused: the running service takes, or keeps without, the microphone type. */
        fun permissionsChanged() {
            running?.refresh()
        }

        fun selectOutput(id: Int) {
            running?.pick(id)
        }

        fun stop(c: Context) {
            runCatching { c.stopService(Intent(c, CallService::class.java)) }
        }
    }

    private var state = JSONObject()
    private var types = 0
    private var cpu: PowerManager.WakeLock? = null
    private var wifi: WifiManager.WifiLock? = null
    private var proximity: PowerManager.WakeLock? = null
    private var deviceListener: Any? = null
    private val output = CallOutput()
    private val devices = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(added: Array<AudioDeviceInfo>) = outputsChanged()
        override fun onAudioDevicesRemoved(removed: Array<AudioDeviceInfo>) = outputsChanged()
    }

    // An accessory can appear without changing the active route. Update the picker as well.
    private fun outputsChanged() {
        if (running !== this || !state.optBoolean("active")) return
        route()
        refresh()
    }

    private fun route(starting: Boolean = false) {
        val camera = state.optBoolean("camera") && !Audio.legacyHeadset(this)
        val current = Audio.current(this)
        val target = output.target(Audio.routes(this), current, camera)
        if (target != null && (starting || target != current)) Audio.select(this, target)
    }

    private fun pick(id: Int) {
        if (Audio.select(this, id)) output.picked = id
        refresh()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        Crashes.install(this)
        running = this
        val pm = getSystemService(PowerManager::class.java)
        cpu = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "dither:call").apply { acquire(6 * 3600_000L) }
        @Suppress("DEPRECATION")
        wifi = getSystemService(WifiManager::class.java).createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "dither:call").apply { acquire() }
        if (pm.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) proximity = pm.newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, "dither:ear")
        val audio = getSystemService(AudioManager::class.java)
        // The WebView plays media and may open its microphone after the first audio arrives.
        // Own communication mode for the whole call, including when listening without a mic.
        audio.mode = AudioManager.MODE_IN_COMMUNICATION
        audio.registerAudioDeviceCallback(devices, null)
        if (Build.VERSION.SDK_INT >= 31) {
            val l = AudioManager.OnCommunicationDeviceChangedListener { if (running === this) refresh() }
            audio.addOnCommunicationDeviceChangedListener(mainExecutor, l)
            deviceListener = l
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            HANGUP -> {
                if (!state.optBoolean("active")) stopSelf()
                else if (intent.identifier == hangupId()) hangUp()
            }
            MUTE -> Push.toPage(BridgeEvent.CALL_MUTE.message().put(BridgeField.MUTED, !state.optBoolean(BridgeField.MUTED)))
            ROUTE -> {
                val routes = Audio.routes(this)
                val current = Audio.current(this)
                if (routes.isNotEmpty()) pick(routes[(routes.indexOfFirst { it.id == current } + 1) % routes.size].id)
            }
            else -> {
                val parsed = intent?.getStringExtra("state")?.let { runCatching { JSONObject(it) }.getOrNull() }
                apply(parsed ?: state)
            }
        }
        return START_NOT_STICKY
    }

    fun apply(s: JSONObject) {
        val starting = !state.optBoolean("active")
        val changed = state.optBoolean("camera") != s.optBoolean("camera") ||
            state.optString("phase") != s.optString("phase")
        state = s
        if (starting || changed) route(starting)
        refresh()
    }

    /** `phoneCall` always; `microphone` too while the app holds the microphone. */
    private fun wantedTypes(): Int {
        val mic = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        return ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL or (if (mic) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0)
    }

    /**
     * The notification, and the service's types when they change. Only a change of types calls startForeground again:
     * Android checks a `microphone` type against the app being in the foreground at each call, and a route or phase
     * change can come with the screen off.
     */
    fun refresh() {
        val n = build()
        val want = wantedTypes()
        if (want != types) {
            try {
                startForeground(ID, n, want)
                types = want
            } catch (e: Exception) {
                Log.w(TAG, "foreground as $want refused", e)
                Crashes.note(this, "/android/call-service", e)
                // Already in the foreground with what it had: keep that. Not yet: try the type that needs no runtime
                // permission if we asked for more, else stop cleanly instead of crashing.
                if (types == 0) {
                    val fallback = ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL
                    if (want != fallback) {
                        try {
                            startForeground(ID, n, fallback)
                            types = fallback
                        } catch (e2: Exception) {
                            Log.w(TAG, "foreground fallback refused", e2)
                            Crashes.note(this, "/android/call-service", e2)
                            stopSelf()
                            return
                        }
                    } else {
                        stopSelf()
                        return
                    }
                } else {
                    getSystemService(NotificationManager::class.java).notify(ID, n)
                }
            }
        } else getSystemService(NotificationManager::class.java).notify(ID, n)
        // Held to the ear on the earpiece: the screen goes off, as in a phone call.
        val ear = Audio.currentRoute(this)?.kind == "earpiece"
        proximity?.let { if (ear && !it.isHeld) it.acquire(6 * 3600_000L) else if (!ear && it.isHeld) it.release() }
        Push.toPage(Audio.state(this))
    }

    // The notification can outlive its call. Extras alone would reuse a previous PendingIntent.
    private fun hangupId() = state.optString("key").ifEmpty { "joining:${state.optLong("since")}" }

    private fun hangUp() {
        val key = state.optString("key")
        Push.toPage(BridgeEvent.CALL_HANGUP.message().put(BridgeField.KEY, key))
        // A suspended WebView may not process the tap. Race it with the same leave
        // through the hub, scoped to this owner. Release the service on confirmation
        // even if the page has yet to wake up and close its media tracks.
        if (key.isNotEmpty()) Thread {
            runCatching {
                val (code, body) = Hub.request(applicationContext, "POST", "/api/calls/leave", JSONObject().put("key", key))
                if (code in 200..299 && JSONObject(body).optBoolean("left")) mainExecutor.execute {
                    if (running === this && hangupId() == key) stopSelf()
                }
            }.onFailure { Log.w(TAG, "could not reach the hub to hang up", it) }
        }.start()
    }

    private fun action(name: String, title: String): Notification.Action {
        val intent = Intent(this, CallService::class.java).setAction(name)
        if (name == HANGUP) intent.identifier = hangupId()
        val pi = PendingIntent.getService(this, name.hashCode(), intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        return Notification.Action.Builder(null, title, pi).build()
    }

    private fun build(): Notification {
        val conv = state.optString("conversationId").ifEmpty { null }
        val live = state.optString("phase") == "live"
        val muted = state.optBoolean("muted")
        val title = state.optString("title").ifEmpty { "Call" }
        val routes = Audio.routes(this)
        val current = Audio.current(this)
        val output = routes.firstOrNull { it.id == current }?.name
        val canMute = state.optBoolean("canMute", true)
        val status = when {
            !live -> "Connecting…"
            !canMute -> "Listening only"
            muted -> "In the call, muted"
            else -> "In the call"
        }
        val b = Notification.Builder(this, Notifications.CALLS)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(getColor(R.color.accent))
            .setContentTitle(title)
            .setContentText(if (routes.size == 1 && output != null) "$status · $output" else status)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_CALL)
            .setContentIntent(Notifications.open(this, conv?.let { "/inbox/c/$it" }, ID))
            .setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
            .addAction(action(HANGUP, "Hang up"))
        if (canMute) b.addAction(action(MUTE, if (muted) "Unmute" else "Mute"))
        if (routes.size > 1) b.addAction(action(ROUTE, "Audio: ${output ?: "default"}"))
        val since = state.optLong("since")
        if (live && since > 0) b.setWhen(since).setUsesChronometer(true).setShowWhen(true)
        return b.build()
    }

    override fun onDestroy() {
        running = null
        getSystemService(AudioManager::class.java).unregisterAudioDeviceCallback(devices)
        if (Build.VERSION.SDK_INT >= 31) (deviceListener as? AudioManager.OnCommunicationDeviceChangedListener)?.let { getSystemService(AudioManager::class.java).removeOnCommunicationDeviceChangedListener(it) }
        Audio.reset(this)
        getSystemService(AudioManager::class.java).mode = AudioManager.MODE_NORMAL
        cpu?.takeIf { it.isHeld }?.release()
        wifi?.takeIf { it.isHeld }?.release()
        proximity?.takeIf { it.isHeld }?.release()
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }
}
