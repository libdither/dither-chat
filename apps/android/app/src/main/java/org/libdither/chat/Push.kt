package org.libdither.chat

import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

/**
 * Push through UnifiedPush. A WebView has no Push API, so the page cannot subscribe as a browser does. Instead a
 * distributor app (ntfy, say) holds one connection for every app that uses it, and gives this app an endpoint plus
 * RFC 8291 keys: the same shape as a browser subscription. The app registers it with the hub itself, so a new
 * endpoint (distributors rotate them) reaches the hub even while the page is closed.
 */
object Push {
    private const val TAG = "DitherPush"
    const val INSTANCE = "default"
    var vapid: String? = null
    private val main by lazy { Handler(Looper.getMainLooper()) }
    // Best effort only. Never delay the push copy, a notification or a tap behind network I/O.
    private val previews = ThreadPoolExecutor(0, 1, 10, TimeUnit.SECONDS, ArrayBlockingQueue(2), ThreadPoolExecutor.DiscardOldestPolicy())
    private val ridLock = Any()
    private val pendingRegisterRids = ArrayList<Any>()

    internal fun addPendingRegisterRid(rid: Any?) {
        if (rid == null || rid === JSONObject.NULL) return
        synchronized(ridLock) { pendingRegisterRids.add(rid) }
    }

    internal fun takePendingRegisterRids(): List<Any> =
        synchronized(ridLock) {
            if (pendingRegisterRids.isEmpty()) emptyList()
            else ArrayList(pendingRegisterRids).also { pendingRegisterRids.clear() }
        }

    internal fun buildRegisterReplies(rids: List<Any>, build: () -> JSONObject): List<JSONObject> =
        if (rids.isEmpty()) listOf(build())
        else rids.map { rid -> BridgeContract.withRid(build(), rid) }

    private fun replyRegister(rids: List<Any>, build: () -> JSONObject) {
        for (o in buildRegisterReplies(rids, build)) toPage(o)
    }

    fun error(msg: String): JSONObject = BridgeEvent.PUSH_ERROR.message().put(BridgeField.ERROR, msg)

    internal fun statusJson(endpoint: String?, p256dh: String?, auth: String?): JSONObject {
        val o = BridgeEvent.PUSH.message()
        if (endpoint == null) return o.put("endpoint", JSONObject.NULL)
        return o.put("endpoint", endpoint).put("p256dh", p256dh ?: "").put("auth", auth ?: "")
    }

    fun status(c: Context): JSONObject {
        val p = Hub.prefs(c)
        return statusJson(p.getString("push.endpoint", null), p.getString("push.p256dh", ""), p.getString("push.auth", ""))
    }

    fun register(c: Context) = UnifiedPush.register(c, INSTANCE, "dither-chat", vapid)

    fun unregister(c: Context) {
        UnifiedPush.unregister(c, INSTANCE)
        forget(c)
        toPage(status(c))
    }

    /** On the main thread, to whichever page is open. */
    fun toPage(o: JSONObject) {
        main.post { MainActivity.current?.bridge?.send(o) }
    }

    private fun forget(c: Context) {
        val p = Hub.prefs(c)
        val old = p.getString("push.endpoint", null) ?: return
        p.edit().remove("push.endpoint").remove("push.p256dh").remove("push.auth").apply()
        Thread { runCatching { Hub.request(c, "POST", "/api/push/unsubscribe", JSONObject().put("endpoint", old)) } }.start()
    }

    internal fun subscribeBody(url: String, p256dh: String, auth: String, model: String, oldEndpoint: String? = null): JSONObject {
        val sub = JSONObject().put("endpoint", url).put("keys", JSONObject().put("p256dh", p256dh).put("auth", auth))
        return JSONObject().put("subscription", sub).put("label", "Android app, $model").put("clears", true)
            .apply { if (oldEndpoint != null && oldEndpoint != url) put("oldEndpoint", oldEndpoint) }
    }

    internal fun refusalError(text: String): JSONObject {
        val refusal = runCatching { JSONObject(text) }.getOrNull()
        val o = error("The hub did not take this device's endpoint: ${Hub.errorOf(text)}")
        refusal?.optString("server")?.takeIf { it.isNotEmpty() }?.let { o.put("server", it).put("http", refusal.optBoolean("http")) }
        return o
    }

    fun onEndpoint(c: Context, e: PushEndpoint) {
        val rids = takePendingRegisterRids()
        val keys = e.pubKeySet ?: return replyRegister(rids) { error("The distributor gave no encryption keys.") }
        val p = Hub.prefs(c)
        val old = p.getString("push.endpoint", null)
        Thread {
            val (code, text) = runCatching { Hub.request(c, "POST", "/api/push/subscribe", subscribeBody(e.url, keys.pubKey, keys.auth, Build.MODEL, old)) }
                .getOrElse { 0 to (it.message ?: "network error") }
            if (code !in 200..299) {
                Log.w(TAG, "the hub refused the endpoint: $code")
                // The hub names the push server it does not send to yet; the page offers to allow it.
                return@Thread replyRegister(rids) { refusalError(text) }
            }
            p.edit().putString("push.endpoint", e.url).putString("push.p256dh", keys.pubKey).putString("push.auth", keys.auth).apply()
            if (old != null && old != e.url) runCatching { Hub.request(c, "POST", "/api/push/unsubscribe", JSONObject().put("endpoint", old)) }
            replyRegister(rids) { status(c) }
        }.start()
    }

    internal fun failedError(reason: FailedReason, distributorPkg: String?): JSONObject =
        error(when (reason) {
            FailedReason.NETWORK -> "The distributor could not reach its server. Try again when online."
            FailedReason.ACTION_REQUIRED -> "The distributor needs something from you first: open it."
            FailedReason.VAPID_REQUIRED -> "The distributor wants a VAPID key, and the hub sent none."
            else -> "The distributor refused ($reason)."
        }).also { o ->
            if (reason == FailedReason.ACTION_REQUIRED && distributorPkg != null) o.put("action", "open").put("pkg", distributorPkg)
        }

    fun onFailed(c: Context, reason: FailedReason) {
        val pkg = UnifiedPush.getAckDistributor(c) ?: UnifiedPush.getSavedDistributor(c)
        val rids = takePendingRegisterRids()
        replyRegister(rids) { failedError(reason, pkg) }
    }

    fun onUnregistered(c: Context) {
        forget(c)
        toPage(status(c))
    }

    internal fun arrivedEvent(kept: List<JSONObject>): JSONObject? =
        if (kept.isEmpty()) null else BridgeEvent.ARRIVED.message().put(BridgeField.LIST, JSONArray().also { a -> kept.forEach { a.put(it) } })

    internal fun testConfirmationId(d: JSONObject): String? {
        val device = d.optString("device")
        return if (d.optBoolean("test") && device.isNotEmpty()) device else null
    }

    internal fun parsePayload(decrypted: Boolean, content: ByteArray): JSONObject? {
        if (!decrypted) return null
        return runCatching { JSONObject(String(content, Charsets.UTF_8)) }.getOrNull()
    }

    /**
     * A push's payload, decrypted: its notification, its copy or reads kept, a test confirmed. The debug build's
     * DebugPushReceiver hands its payloads here too, so the emulator tests take the same path as a real push.
     */
    fun arrived(c: Context, d: JSONObject) {
        val app = c.applicationContext
        val refresh = d.has("refreshOf")
        if (!refresh) Notifications.show(c, d)
        // Serialize refreshes with each other. A dismissed or replaced row receives no more copies.
        Arrived.work.execute {
            if (refresh && !runCatching { NotificationRender.refresh(app, d) }.getOrDefault(false)) return@execute
            runCatching { Arrived.keep(app, d) }
                .onSuccess { r -> arrivedEvent(r)?.let(::toPage) }
                .onFailure { Log.w(TAG, "arrived not kept", it) }
        }
        if (!refresh && MainActivity.resumed == null && !d.optBoolean("keep") && d.has("conv")) {
            val id = d.optString("messageId")
            val conv = d.optString("conversationId")
            val origin = Hub.origin(app)
            val at = System.currentTimeMillis()
            if (origin != null && conv.isNotEmpty() && id.matches(Regex("msg_[A-Za-z0-9_-]+"))) {
                val session = Arrived.generation()
                previews.execute {
                    if (System.currentTimeMillis() - at > 1_500 || Hub.origin(app) != origin || Arrived.generation() != session) return@execute
                    val page = runCatching { Hub.tapContext(origin, id, background = true) }.getOrNull() ?: return@execute
                    Arrived.work.execute {
                        if (Hub.origin(app) == origin) runCatching { Arrived.savePreview(app.filesDir, origin.toString(), id, conv, page, at, session) }
                    }
                }
            }
        }
        // A test asks to be confirmed, so Settings can tell "ntfy took it" from "it reached the phone".
        val device = testConfirmationId(d)
        if (device != null) {
            Thread { runCatching { Hub.request(app, "POST", "/api/push/arrived", JSONObject().put("id", device)) } }.start()
        }
    }
}

/** The connector's callbacks. It has already decrypted the message with this app's keys. */
class PushReceiver : PushService() {
    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) = Push.onEndpoint(this, endpoint)

    override fun onMessage(message: PushMessage, instance: String) {
        if (!message.decrypted) {
            Log.w("DitherPush", "dropped a push that was not encrypted for this app")
            return
        }
        val d = Push.parsePayload(true, message.content) ?: return
        Push.arrived(this, d)
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) = Push.onFailed(this, reason)

    override fun onUnregistered(instance: String) = Push.onUnregistered(this)
}
