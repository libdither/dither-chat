package org.libdither.chat

import android.app.NotificationManager
import android.net.Uri
import android.os.PowerManager
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import org.json.JSONArray
import org.json.JSONObject
import org.unifiedpush.android.connector.UnifiedPush
import java.util.concurrent.Executor
import java.util.concurrent.Executors

internal class BridgeChannel {
    private var sink: ((String) -> Unit)? = null
    private val queue = ArrayList<String>()

    val connected: Boolean get() = sink != null

    fun attach(post: (String) -> Unit) {
        sink = post
    }

    fun flushQueue() {
        val s = sink ?: return
        if (queue.isEmpty()) return
        val pending = ArrayList(queue)
        queue.clear()
        pending.forEach(s)
    }

    /** To the page if one is listening, else dropped: for what is stale a moment later (the keyboard's height). */
    fun sendLive(o: JSONObject) {
        sink?.invoke(o.toString())
    }

    /** To the page, or held until it says hello. */
    fun send(o: JSONObject) {
        val s = o.toString()
        sink?.invoke(s) ?: queue.add(s)
    }
}

/**
 * The page's side is packages/web/src/android.ts. Registered with an allowed-origin rule of the hub's origin only, so
 * no other page, frame or redirect target can post here; the check below repeats it. Runs on the main thread.
 */
class Bridge(private val activity: MainActivity, private val origin: Uri) : WebViewCompat.WebMessageListener {
    internal data class ClearItem(val tag: String, val upTo: Long?)
    internal data class MediaQuery(val rid: Any?, val album: String?, val before: String?, val limit: Int)
    internal data class FilesQuery(val rid: Any?, val path: String, val query: String?, val recent: Boolean)

    internal interface Handler {
        fun onHello(channel: BridgeChannel, crashAck: Boolean, shares: Boolean)
        fun onArrivedDone(upTo: Long)
        fun onCrashesList(rid: Any?, channel: BridgeChannel)
        fun onCrashesDone(ids: List<String>, rid: Any?, channel: BridgeChannel)
        fun onPageTiming(kind: String, ms: Long, source: String?)
        fun onProbe(ms: Long, at: Long, origin: Long)
        fun onCall(m: JSONObject)
        fun onMedia(m: JSONObject)
        fun onAudioGet(rid: Any?, channel: BridgeChannel)
        fun onAudioSet(id: Int, rid: Any?, channel: BridgeChannel)
        fun onPushRegister(vapid: String, rid: Any?)
        fun onPushUnregister()
        fun onPushStatus(rid: Any?, channel: BridgeChannel)
        fun onTheme(bg: String)
        fun onLinks(kinds: Set<String>)
        fun onLinkDone(id: Int, handled: Boolean): Boolean
        fun onHubChange()
        fun onOpen(what: String, pkg: String?)
        fun onUploadPick(accountId: String, mode: String)
        fun onUploadPause()
        fun onUploadResume()
        fun onUploadForget()
        fun onUploadStatus(rid: Any?, channel: BridgeChannel)
        fun onDeviceMedia(query: MediaQuery, channel: BridgeChannel)
        fun onDeviceFiles(query: FilesQuery, channel: BridgeChannel)
        fun onDeviceMediaAccess()
        fun onDeviceFilesAccess()
        fun onShareDone(id: Int)
        fun onKeyboard(page: Boolean)
        fun onFile(url: String, name: String?, mime: String?)
        fun onClearNotification(tag: String, upTo: Long?)
        fun onLocus(conversationId: String?)
        fun onCamera(action: String, m: JSONObject)
    }

    companion object {
        private val infoWork: Executor = Executors.newSingleThreadExecutor { r ->
            Thread(r, "dither-bridge-info").apply { isDaemon = true }
        }

        internal fun sendInfoAsync(
            channel: BridgeChannel,
            executor: Executor,
            buildInfo: () -> JSONObject,
            postToUi: (() -> Unit) -> Unit,
        ) {
            if (!channel.connected) return
            executor.execute {
                val payload = runCatching(buildInfo).getOrNull() ?: return@execute
                postToUi { if (channel.connected) channel.send(payload) }
            }
        }

        internal fun sendResumed(
            channel: BridgeChannel,
            executor: Executor,
            buildInfo: () -> JSONObject,
            postToUi: (() -> Unit) -> Unit,
        ) {
            if (!channel.connected) return
            channel.sendLive(JSONObject().put("t", "resume"))
            sendInfoAsync(channel, executor, buildInfo, postToUi)
        }

        internal fun acceptOrigin(
            isMainFrame: Boolean,
            sourceScheme: String?,
            sourceHost: String?,
            sourcePort: Int,
            expectedScheme: String?,
            expectedHost: String?,
            expectedPort: Int,
        ): Boolean =
            isMainFrame && Hub.sameOrigin(sourceScheme, sourceHost, sourcePort, expectedScheme, expectedHost, expectedPort)

        internal fun parseMessage(raw: String?): JSONObject? =
            runCatching { JSONObject(raw ?: return null) }.getOrNull()

        internal fun parseRid(m: JSONObject): Any? {
            val rid = m.opt("rid")
            return if (rid == null || rid === JSONObject.NULL) null else rid
        }

        internal fun parseCrashAck(m: JSONObject): Boolean = m.optInt("crashAck", 0) >= 1

        internal fun withRid(o: JSONObject, rid: Any?): JSONObject {
            if (rid != null && rid !== JSONObject.NULL) o.put("rid", rid)
            return o
        }

        internal fun parseCrashIds(m: JSONObject): List<String> {
            val arr = m.optJSONArray("ids") ?: return emptyList()
            val out = ArrayList<String>(arr.length())
            for (i in 0 until arr.length()) {
                val id = arr.optString(i).ifEmpty { continue }
                out.add(id)
            }
            return out
        }

        internal fun parseClearItems(m: JSONObject): List<ClearItem> {
            val items = m.optJSONArray("items") ?: return emptyList()
            val out = ArrayList<ClearItem>(items.length())
            for (i in 0 until items.length()) {
                val item = items.optJSONObject(i) ?: continue
                val tag = item.optString("tag").ifEmpty { continue }
                val upTo = if (item.opt("upTo") is Number) item.getLong("upTo") else null
                out.add(ClearItem(tag, upTo))
            }
            return out
        }

        internal fun parseMediaQuery(m: JSONObject): MediaQuery = MediaQuery(
            rid = parseRid(m),
            album = m.optString("album").ifEmpty { null },
            before = m.optString("before").ifEmpty { null },
            limit = m.optInt("limit", 60).coerceIn(1, 300),
        )

        internal fun parseFilesQuery(m: JSONObject): FilesQuery = FilesQuery(
            rid = parseRid(m),
            path = m.optString("path"),
            query = m.optString("q").ifEmpty { null },
            recent = m.optBoolean("recent"),
        )

        internal fun parseKeyboard(m: JSONObject, sdkInt: Int): Boolean =
            m.optBoolean("page") && sdkInt >= 30

        internal fun opensForSdk(sdkInt: Int): List<String> =
            listOf("app", "appInfo", "notifications", "notifications.clear", "file", "upload", "device", "camera", "crashes.done") +
                (if (sdkInt >= 30) listOf("keyboard") else emptyList()) +
                (if (sdkInt >= 31) listOf("linkSettings") else emptyList()) + "links"

        internal fun dispatch(m: JSONObject, channel: BridgeChannel, attach: () -> Unit, handler: Handler, sdkInt: Int): Boolean {
            val rid = parseRid(m)
            when (val t = m.optString("t")) {
                "hello" -> {
                    attach()
                    handler.onHello(channel, parseCrashAck(m), m.optBoolean("shares"))
                    channel.flushQueue()
                }
                "arrived.done" -> handler.onArrivedDone(m.optLong("upTo"))
                "crashes.list", "crashes.take" -> handler.onCrashesList(rid, channel)
                "crashes.done" -> handler.onCrashesDone(parseCrashIds(m), rid, channel)
                "ready" -> handler.onPageTiming("content", m.optLong("ms"), m.optString("source"))
                "fresh" -> handler.onPageTiming("fresh from the hub", m.optLong("ms"), null)
                "probe" -> handler.onProbe(m.optLong("ms"), m.optLong("at"), m.optLong("origin"))
                "call" -> handler.onCall(m)
                "media" -> handler.onMedia(m)
                "audio.get" -> handler.onAudioGet(rid, channel)
                "audio.set" -> handler.onAudioSet(m.optInt("id"), rid, channel)
                "push.register" -> handler.onPushRegister(m.optString("vapid"), rid)
                "push.unregister" -> handler.onPushUnregister()
                "push.status" -> handler.onPushStatus(rid, channel)
                "theme" -> handler.onTheme(m.optString("bg"))
                "links.set" -> {
                    val a = m.optJSONArray("kinds") ?: return false
                    handler.onLinks((0 until a.length()).map { a.optString(it) }.toSet())
                }
                "link.done" -> {
                    val accepted = handler.onLinkDone(m.optInt("id", -1), m.optBoolean("handled"))
                    channel.send(withRid(JSONObject().put("t", t).put("accepted", accepted), rid))
                }
                "hub.change" -> handler.onHubChange()
                "open" -> handler.onOpen(m.optString("what"), m.optString("pkg").ifEmpty { null })
                "upload.pick" -> handler.onUploadPick(m.optString("accountId"), m.optString("mode"))
                "upload.pause" -> handler.onUploadPause()
                "upload.resume" -> handler.onUploadResume()
                "upload.forget" -> handler.onUploadForget()
                "upload.status" -> handler.onUploadStatus(rid, channel)
                "device.media" -> handler.onDeviceMedia(parseMediaQuery(m), channel)
                "device.files" -> handler.onDeviceFiles(parseFilesQuery(m), channel)
                "device.mediaAccess" -> handler.onDeviceMediaAccess()
                "device.filesAccess" -> handler.onDeviceFilesAccess()
                "share.done" -> handler.onShareDone(m.optInt("id", -1))
                "keyboard" -> handler.onKeyboard(parseKeyboard(m, sdkInt))
                "file" -> handler.onFile(m.optString("url"), m.optString("name").ifEmpty { null }, m.optString("mime").ifEmpty { null })
                "notifications.clear" -> {
                    for (item in parseClearItems(m)) handler.onClearNotification(item.tag, item.upTo)
                }
                "locus" -> handler.onLocus(m.optString("conversationId").ifEmpty { null })
                "camera.open", "camera.close", "camera.rect", "camera.mode", "camera.flip", "camera.flash",
                "camera.torch", "camera.zoom", "camera.exposure", "camera.focus", "camera.settings",
                "camera.shoot", "camera.recordStart", "camera.recordPause", "camera.recordResume",
                "camera.recordStop", "camera.system" -> handler.onCamera(t, m)
                else -> return false
            }
            return true
        }
    }

    private val channel = BridgeChannel()
    private var acceptsShares = false

    internal fun offerShare() {
        if (channel.connected) activity.incoming.offer(acceptsShares, channel::sendLive)
    }

    private val handler = object : Handler {
        override fun onHello(channel: BridgeChannel, crashAck: Boolean, shares: Boolean) {
            // A new page (first load, or a reload for an update): it replaces the old one's channel, and says again
            // whether it keeps the keyboard's room itself.
            activity.pageKeyboard = false
            activity.nativeCamera?.close()
            // What the old page played went with it.
            activity.onMedia(JSONObject().put("state", "none"))
            channel.send(info())
            acceptsShares = shares
            offerShare()
            channel.send(Push.status(activity))
            channel.send(Uploads.state(activity))
            // What took the app down since a page last heard (Crashes.kt): only read non-destructively when
            // the web page advertises `crashAck >= 1` in `hello`; older pages fall back to legacy destructive
            // `take()` so persisted crashes aren't re-uploaded forever.
            Crashes.pending(activity, crashAck).takeIf { it.length() > 0 }?.let { channel.send(JSONObject().put("t", "crashes").put("list", it)) }
            // What pushes brought since the hub last caught this app up (Arrived.kt): shown before it answers. Read
            // off the main thread; always sent, so the page knows there is nothing more to come.
            Arrived.work.execute {
                val list = runCatching { Arrived.list(activity) }.getOrDefault(JSONArray())
                activity.runOnUiThread { channel.send(JSONObject().put("t", "arrived").put("list", list)) }
            }
        }

        override fun onArrivedDone(upTo: Long) = Arrived.work.execute { runCatching { Arrived.done(activity, upTo) } }
        override fun onCrashesList(rid: Any?, channel: BridgeChannel) {
            channel.send(withRid(JSONObject().put("t", "crashes").put("list", Crashes.list(activity)), rid))
        }
        override fun onCrashesDone(ids: List<String>, rid: Any?, channel: BridgeChannel) {
            val removed = runCatching { Crashes.done(activity, ids) }.getOrDefault(0)
            if (rid != null) channel.send(withRid(JSONObject().put("t", "crashes.done").put("ok", true).put("removed", removed), rid))
        }
        override fun onPageTiming(kind: String, ms: Long, source: String?) = activity.onPageTiming(kind, ms, source)
        override fun onProbe(ms: Long, at: Long, origin: Long) = activity.onProbe(ms, at, origin)
        override fun onCall(m: JSONObject) = activity.onCall(m)
        override fun onMedia(m: JSONObject) = activity.onMedia(m)
        override fun onAudioGet(rid: Any?, channel: BridgeChannel) = channel.send(withRid(Audio.state(activity), rid))
        override fun onAudioSet(id: Int, rid: Any?, channel: BridgeChannel) {
            CallService.selectOutput(id)
            channel.send(withRid(Audio.state(activity), rid))
        }
        override fun onPushRegister(vapid: String, rid: Any?) = activity.registerPush(vapid, rid)
        override fun onPushUnregister() = Push.unregister(activity)
        override fun onPushStatus(rid: Any?, channel: BridgeChannel) = channel.send(withRid(Push.status(activity), rid))
        override fun onTheme(bg: String) = activity.onTheme(bg)
        override fun onLinks(kinds: Set<String>) = activity.links.synced(kinds)
        override fun onLinkDone(id: Int, handled: Boolean) = activity.links.finish(id, handled)
        override fun onHubChange() = activity.changeHub()
        override fun onOpen(what: String, pkg: String?) = activity.openForPage(what, pkg)
        override fun onUploadPick(accountId: String, mode: String) = activity.pickUpload(accountId, mode)
        override fun onUploadPause() = UploadService.pause(activity)
        override fun onUploadResume() = activity.resumeUpload()
        override fun onUploadForget() = activity.forgetUpload()
        override fun onUploadStatus(rid: Any?, channel: BridgeChannel) = channel.send(withRid(Uploads.state(activity), rid))
        override fun onDeviceMedia(query: MediaQuery, channel: BridgeChannel) {
            Device.run(activity, { Device.media(activity, query.album, query.before, query.limit) }) { channel.send(withRid(it.put("t", "device.media"), query.rid)) }
        }
        override fun onDeviceFiles(query: FilesQuery, channel: BridgeChannel) {
            Device.run(activity, { Device.files(activity, query.path, query.query, query.recent) }) { channel.send(withRid(it.put("t", "device.files"), query.rid)) }
        }
        override fun onDeviceMediaAccess() = activity.askMediaAccess()
        override fun onDeviceFilesAccess() = activity.askFilesAccess()
        override fun onShareDone(id: Int) = activity.incoming.clear(id)
        override fun onKeyboard(page: Boolean) { activity.pageKeyboard = page }
        override fun onFile(url: String, name: String?, mime: String?) = activity.openFileForPage(url, name, mime)
        override fun onClearNotification(tag: String, upTo: Long?) = Notifications.clearAsync(activity, tag, upTo)
        override fun onLocus(conversationId: String?) = activity.onLocus(conversationId)
        override fun onCamera(action: String, m: JSONObject) {
            val cam = activity.nativeCamera ?: return
            when (action) {
                "camera.open" -> cam.open(m)
                "camera.close" -> cam.close()
                "camera.rect" -> cam.setRect(m.optDouble("x"), m.optDouble("y"), m.optDouble("w"), m.optDouble("h"))
                "camera.mode" -> cam.setMode(m.optString("mode"))
                "camera.flip" -> cam.flip()
                "camera.flash" -> cam.setFlash(m.optString("flash"))
                "camera.torch" -> cam.setTorch(m.optBoolean("on"))
                "camera.zoom" -> cam.setZoom(m.optDouble("ratio", 1.0).toFloat())
                "camera.exposure" -> cam.setExposure(m.optInt("index", 0))
                "camera.focus" -> cam.focus(m.optDouble("x", -1.0).toFloat(), m.optDouble("y", -1.0).toFloat(), m.optBoolean("lock", false))
                "camera.settings" -> cam.updateSettings(m)
                "camera.shoot" -> cam.shoot(m)
                "camera.recordStart" -> cam.startRecording(m)
                "camera.recordPause" -> cam.pauseRecording()
                "camera.recordResume" -> cam.resumeRecording()
                "camera.recordStop" -> cam.stopRecording()
                "camera.system" -> cam.openSystemCamera()
            }
        }
    }

    override fun onPostMessage(view: WebView, message: WebMessageCompat, sourceOrigin: Uri, isMainFrame: Boolean, replyProxy: JavaScriptReplyProxy) {
        if (!acceptOrigin(isMainFrame, sourceOrigin.scheme, sourceOrigin.host, sourceOrigin.port, origin.scheme, origin.host, origin.port)) return
        if (activity.bridge !== this) return
        val m = parseMessage(message.data) ?: return
        if (m.optString("t") == "hello" && !m.optBoolean("links")) activity.links.unavailable()
        dispatch(m, channel, { channel.attach(replyProxy::postMessage) }, handler, android.os.Build.VERSION.SDK_INT)
    }

    /** A distributor may have been installed meanwhile, or access to photos and files given: wake the live socket immediately on the main thread, then refresh `info` off-thread so Binder IPCs never stall return to the app. */
    fun resumed() {
        if (!channel.connected) return
        sendResumed(channel, infoWork, ::info) { block ->
            activity.runOnUiThread { if (activity.bridge === this) block() }
        }
    }

    /** After Android answered a permission request. */
    fun refresh() {
        if (!channel.connected) return
        sendInfoAsync(channel, infoWork, ::info) { block ->
            activity.runOnUiThread { if (activity.bridge === this) block() }
        }
    }

    /** Active transport, VPN, or IP addresses changed while the app is visible: wake the live socket immediately. */
    fun networkChanged() {
        sendLive(JSONObject().put("t", "network"))
    }

    /** Version, the UnifiedPush distributors and whether Android lets them run in the background, and what can be opened. */
    private fun info(): JSONObject {
        val power = activity.getSystemService(PowerManager::class.java)
        val distributors = JSONArray()
        for (pkg in UnifiedPush.getDistributors(activity)) {
            distributors.put(JSONObject().put("pkg", pkg).put("label", activity.appLabel(pkg)).put("batteryOk", power.isIgnoringBatteryOptimizations(pkg)))
        }
        return JSONObject()
            .put("t", "info")
            .put("version", activity.packageManager.getPackageInfo(activity.packageName, 0).versionName)
            .put("distributors", distributors)
            .put("current", UnifiedPush.getAckDistributor(activity) ?: UnifiedPush.getSavedDistributor(activity) ?: JSONObject.NULL)
            .put("notifications", activity.getSystemService(NotificationManager::class.java).areNotificationsEnabled())
            .put("opens", JSONArray(opensForSdk(android.os.Build.VERSION.SDK_INT)))
            .put("linkHosts", activity.links.selectedHosts()?.let { JSONArray(it) })
            .put("device", Device.access(activity))
    }

    /** To the page if one is listening, else dropped: for what is stale a moment later (the keyboard's height). */
    fun sendLive(o: JSONObject) = channel.sendLive(o)

    /** To the page, or held until it says hello. */
    fun send(o: JSONObject) = channel.send(o)
}
