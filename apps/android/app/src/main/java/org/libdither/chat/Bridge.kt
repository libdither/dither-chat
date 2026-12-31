package org.libdither.chat

import android.app.NotificationManager
import android.net.Uri
import android.os.PowerManager
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import org.libdither.chat.BridgeContract.rid as parseRid
import org.libdither.chat.BridgeContract.withRid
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
        fun onShareTargets(items: JSONArray)
        fun onShareDone(id: Int)
        fun onKeyboard(page: Boolean)
        fun onFile(url: String, name: String?, mime: String?)
        fun onClearNotification(tag: String, upTo: Long?)
        fun onNotificationsList(rid: Any?, channel: BridgeChannel)
        fun onLocus(conversationId: String?)
        fun onCamera(action: String, m: JSONObject)
    }

    companion object {
        private val tapWork = Executors.newFixedThreadPool(2)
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
            channel.sendLive(BridgeEvent.RESUME.message())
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

        internal fun parseCrashAck(m: JSONObject): Boolean = m.optInt(BridgeField.CRASH_ACK, 0) >= 1

        internal fun parseCrashIds(m: JSONObject): List<String> {
            val arr = m.optJSONArray(BridgeField.IDS) ?: return emptyList()
            val out = ArrayList<String>(arr.length())
            for (i in 0 until arr.length()) {
                val id = arr.optString(i).ifEmpty { continue }
                out.add(id)
            }
            return out
        }

        internal fun parseClearItems(m: JSONObject): List<ClearItem> {
            val items = m.optJSONArray(BridgeField.ITEMS) ?: return emptyList()
            val out = ArrayList<ClearItem>(items.length())
            for (i in 0 until items.length()) {
                val item = items.optJSONObject(i) ?: continue
                val tag = item.optString("tag").ifEmpty { continue }
                val upTo = if (item.opt(BridgeField.UP_TO) is Number) item.getLong(BridgeField.UP_TO) else null
                out.add(ClearItem(tag, upTo))
            }
            return out
        }

        internal fun parseMediaQuery(m: JSONObject): MediaQuery = MediaQuery(
            rid = parseRid(m),
            album = m.optString(BridgeField.ALBUM).ifEmpty { null },
            before = m.optString(BridgeField.BEFORE).ifEmpty { null },
            limit = m.optInt(BridgeField.LIMIT, 60).coerceIn(1, 300),
        )

        internal fun parseFilesQuery(m: JSONObject): FilesQuery = FilesQuery(
            rid = parseRid(m),
            path = m.optString(BridgeField.PATH),
            query = m.optString(BridgeField.Q).ifEmpty { null },
            recent = m.optBoolean(BridgeField.RECENT),
        )

        internal fun parseKeyboard(m: JSONObject, sdkInt: Int): Boolean =
            m.optBoolean(BridgeField.PAGE) && sdkInt >= 30

        internal fun opensForSdk(sdkInt: Int): List<String> =
            listOf("app", "appInfo", "notifications", "notifications.clear", "notifications.list", "notifications.refresh", "file", "upload", "device", "camera", "crashes.done", "share.targets") +
                (if (sdkInt >= 30) listOf("keyboard") else emptyList()) +
                (if (sdkInt >= 31) listOf("linkSettings") else emptyList()) + "links"

        internal fun dispatch(m: JSONObject, channel: BridgeChannel, attach: () -> Unit, handler: Handler, sdkInt: Int): Boolean {
            val rid = parseRid(m)
            when (val command = BridgeCommand.decode(m)) {
                BridgeCommand.HELLO -> {
                    attach()
                    handler.onHello(channel, parseCrashAck(m), m.optBoolean(BridgeField.SHARES))
                    channel.flushQueue()
                }
                BridgeCommand.ARRIVED_DONE -> handler.onArrivedDone(m.optLong(BridgeField.UP_TO))
                BridgeCommand.CRASHES_LIST, BridgeCommand.CRASHES_TAKE -> handler.onCrashesList(rid, channel)
                BridgeCommand.CRASHES_DONE -> handler.onCrashesDone(parseCrashIds(m), rid, channel)
                BridgeCommand.READY -> handler.onPageTiming("content", m.optLong(BridgeField.MS), m.optString(BridgeField.SOURCE))
                BridgeCommand.FRESH -> handler.onPageTiming("fresh from the hub", m.optLong(BridgeField.MS), null)
                BridgeCommand.PROBE -> handler.onProbe(m.optLong(BridgeField.MS), m.optLong(BridgeField.AT), m.optLong(BridgeField.ORIGIN))
                BridgeCommand.CALL -> handler.onCall(m)
                BridgeCommand.MEDIA -> handler.onMedia(m)
                BridgeCommand.AUDIO_GET -> handler.onAudioGet(rid, channel)
                BridgeCommand.AUDIO_SET -> handler.onAudioSet(m.optInt(BridgeField.ID), rid, channel)
                BridgeCommand.PUSH_REGISTER -> handler.onPushRegister(m.optString(BridgeField.VAPID), rid)
                BridgeCommand.PUSH_UNREGISTER -> handler.onPushUnregister()
                BridgeCommand.PUSH_STATUS -> handler.onPushStatus(rid, channel)
                BridgeCommand.THEME -> handler.onTheme(m.optString(BridgeField.BG))
                BridgeCommand.LINKS_SET -> {
                    val a = m.optJSONArray(BridgeField.KINDS) ?: return false
                    handler.onLinks((0 until a.length()).map { a.optString(it) }.toSet())
                }
                BridgeCommand.LINK_DONE -> {
                    val accepted = handler.onLinkDone(m.optInt(BridgeField.ID, -1), m.optBoolean(BridgeField.HANDLED))
                    channel.send(withRid(BridgeEvent.LINK_DONE.message().put(BridgeField.ACCEPTED, accepted), rid))
                }
                BridgeCommand.HUB_CHANGE -> handler.onHubChange()
                BridgeCommand.OPEN -> handler.onOpen(m.optString(BridgeField.WHAT), m.optString(BridgeField.PKG).ifEmpty { null })
                BridgeCommand.UPLOAD_PICK -> handler.onUploadPick(m.optString(BridgeField.ACCOUNT_ID), m.optString(BridgeField.MODE))
                BridgeCommand.UPLOAD_PAUSE -> handler.onUploadPause()
                BridgeCommand.UPLOAD_RESUME -> handler.onUploadResume()
                BridgeCommand.UPLOAD_FORGET -> handler.onUploadForget()
                BridgeCommand.UPLOAD_STATUS -> handler.onUploadStatus(rid, channel)
                BridgeCommand.DEVICE_MEDIA -> handler.onDeviceMedia(parseMediaQuery(m), channel)
                BridgeCommand.DEVICE_FILES -> handler.onDeviceFiles(parseFilesQuery(m), channel)
                BridgeCommand.DEVICE_MEDIA_ACCESS -> handler.onDeviceMediaAccess()
                BridgeCommand.DEVICE_FILES_ACCESS -> handler.onDeviceFilesAccess()
                BridgeCommand.SHARE_TARGETS -> handler.onShareTargets(m.optJSONArray(BridgeField.ITEMS) ?: return false)
                BridgeCommand.SHARE_DONE -> handler.onShareDone(m.optInt(BridgeField.ID, -1))
                BridgeCommand.KEYBOARD -> handler.onKeyboard(parseKeyboard(m, sdkInt))
                BridgeCommand.FILE -> handler.onFile(m.optString(BridgeField.URL), m.optString(BridgeField.NAME).ifEmpty { null }, m.optString(BridgeField.MIME).ifEmpty { null })
                BridgeCommand.NOTIFICATIONS_CLEAR -> {
                    for (item in parseClearItems(m)) handler.onClearNotification(item.tag, item.upTo)
                }
                BridgeCommand.NOTIFICATIONS_LIST -> handler.onNotificationsList(rid, channel)
                BridgeCommand.LOCUS -> handler.onLocus(m.optString(BridgeField.CONVERSATION_ID).ifEmpty { null })
                BridgeCommand.CAMERA_OPEN, BridgeCommand.CAMERA_CLOSE, BridgeCommand.CAMERA_RECT, BridgeCommand.CAMERA_MODE, BridgeCommand.CAMERA_FLIP, BridgeCommand.CAMERA_FLASH,
                BridgeCommand.CAMERA_TORCH, BridgeCommand.CAMERA_ZOOM, BridgeCommand.CAMERA_EXPOSURE, BridgeCommand.CAMERA_FOCUS, BridgeCommand.CAMERA_SETTINGS,
                BridgeCommand.CAMERA_SHOOT, BridgeCommand.CAMERA_RECORD_START, BridgeCommand.CAMERA_RECORD_PAUSE, BridgeCommand.CAMERA_RECORD_RESUME,
                BridgeCommand.CAMERA_RECORD_STOP, BridgeCommand.CAMERA_SYSTEM -> handler.onCamera(command.tag, m)
                null -> return false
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
            activity.onMedia(JSONObject().put(BridgeField.STATE, "none"))
            channel.send(info())
            acceptsShares = shares
            offerShare()
            channel.send(Push.status(activity))
            channel.send(Uploads.state(activity))
            // What took the app down since a page last heard (Crashes.kt): only read non-destructively when
            // the web page advertises `crashAck >= 1` in `hello`; older pages fall back to legacy destructive
            // `take()` so persisted crashes aren't re-uploaded forever.
            Crashes.pending(activity, crashAck).takeIf { it.length() > 0 }?.let { channel.send(BridgeEvent.CRASHES.message().put(BridgeField.LIST, it)) }
            // What pushes brought since the hub last caught this app up (Arrived.kt): shown before it answers. Read
            // off the main thread; always sent, so the page knows there is nothing more to come.
            Arrived.work.execute {
                val list = runCatching { Arrived.list(activity) }.getOrDefault(JSONArray())
                activity.runOnUiThread { channel.send(BridgeEvent.ARRIVED.message().put(BridgeField.LIST, list)) }
            }
        }

        override fun onArrivedDone(upTo: Long) = Arrived.work.execute { runCatching { Arrived.done(activity, upTo) } }
        override fun onCrashesList(rid: Any?, channel: BridgeChannel) {
            channel.send(withRid(BridgeEvent.CRASHES.message().put(BridgeField.LIST, Crashes.list(activity)), rid))
        }
        override fun onCrashesDone(ids: List<String>, rid: Any?, channel: BridgeChannel) {
            val removed = runCatching { Crashes.done(activity, ids) }.getOrDefault(0)
            if (rid != null) channel.send(withRid(BridgeEvent.CRASHES_DONE.message().put(BridgeField.OK, true).put(BridgeField.REMOVED, removed), rid))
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
            Device.run(activity, { Device.media(activity, query.album, query.before, query.limit) }) { channel.send(withRid(BridgeEvent.DEVICE_MEDIA.message(it), query.rid)) }
        }
        override fun onDeviceFiles(query: FilesQuery, channel: BridgeChannel) {
            Device.run(activity, { Device.files(activity, query.path, query.query, query.recent) }) { channel.send(withRid(BridgeEvent.DEVICE_FILES.message(it), query.rid)) }
        }
        override fun onDeviceMediaAccess() = activity.askMediaAccess()
        override fun onDeviceFilesAccess() = activity.askFilesAccess()
        override fun onShareTargets(items: JSONArray) = ConversationShortcuts.sync(activity, items)
        override fun onShareDone(id: Int) = activity.incoming.clear(id)
        override fun onKeyboard(page: Boolean) { activity.pageKeyboard = page }
        override fun onFile(url: String, name: String?, mime: String?) = activity.openFileForPage(url, name, mime)
        override fun onClearNotification(tag: String, upTo: Long?) = Notifications.clearAsync(activity, tag, upTo)
        override fun onNotificationsList(rid: Any?, channel: BridgeChannel) {
            infoWork.execute {
                val items = runCatching { Notifications.activeItems(activity) }.getOrDefault(JSONArray())
                activity.runOnUiThread {
                    if (activity.bridge === this@Bridge && channel.connected) {
                        channel.send(withRid(BridgeEvent.NOTIFICATIONS.message().put(BridgeField.ITEMS, items), rid))
                    }
                }
            }
        }
        override fun onLocus(conversationId: String?) = activity.onLocus(conversationId)
        override fun onCamera(action: String, m: JSONObject) {
            val cam = activity.nativeCamera ?: return
            when (action) {
                BridgeCommand.CAMERA_OPEN.tag -> cam.open(m)
                BridgeCommand.CAMERA_CLOSE.tag -> cam.close()
                BridgeCommand.CAMERA_RECT.tag -> cam.setRect(m.optDouble(BridgeField.X), m.optDouble(BridgeField.Y), m.optDouble(BridgeField.W), m.optDouble(BridgeField.H))
                BridgeCommand.CAMERA_MODE.tag -> cam.setMode(m.optString(BridgeField.MODE))
                BridgeCommand.CAMERA_FLIP.tag -> cam.flip()
                BridgeCommand.CAMERA_FLASH.tag -> cam.setFlash(m.optString(BridgeField.FLASH))
                BridgeCommand.CAMERA_TORCH.tag -> cam.setTorch(m.optBoolean(BridgeField.ON))
                BridgeCommand.CAMERA_ZOOM.tag -> cam.setZoom(m.optDouble(BridgeField.RATIO, 1.0).toFloat())
                BridgeCommand.CAMERA_EXPOSURE.tag -> cam.setExposure(m.optInt(BridgeField.INDEX, 0))
                BridgeCommand.CAMERA_FOCUS.tag -> cam.focus(m.optDouble(BridgeField.X, -1.0).toFloat(), m.optDouble(BridgeField.Y, -1.0).toFloat(), m.optBoolean(BridgeField.LOCK, false))
                BridgeCommand.CAMERA_SETTINGS.tag -> cam.updateSettings(m)
                BridgeCommand.CAMERA_SHOOT.tag -> cam.shoot(m)
                BridgeCommand.CAMERA_RECORD_START.tag -> cam.startRecording(m)
                BridgeCommand.CAMERA_RECORD_PAUSE.tag -> cam.pauseRecording()
                BridgeCommand.CAMERA_RECORD_RESUME.tag -> cam.resumeRecording()
                BridgeCommand.CAMERA_RECORD_STOP.tag -> cam.stopRecording()
                BridgeCommand.CAMERA_SYSTEM.tag -> cam.openSystemCamera()
            }
        }
    }

    override fun onPostMessage(view: WebView, message: WebMessageCompat, sourceOrigin: Uri, isMainFrame: Boolean, replyProxy: JavaScriptReplyProxy) {
        if (!acceptOrigin(isMainFrame, sourceOrigin.scheme, sourceOrigin.host, sourceOrigin.port, origin.scheme, origin.host, origin.port)) return
        if (activity.bridge !== this) return
        val m = BridgeContract.parse(message.data) ?: return
        if (BridgeCommand.decode(m) == BridgeCommand.HELLO && !m.optBoolean(BridgeField.LINKS)) activity.links.unavailable()
        dispatch(m, channel, { channel.attach(replyProxy::postMessage) }, handler, android.os.Build.VERSION.SDK_INT)
    }

    @Volatile private var tap = 0

    /** Race WebView startup. The channel holds an early result until hello. A new tap or WebView wins. */
    fun prefetchTap(hash: String?) {
        val visit = ++tap
        val id = Notifications.tappedMessage(hash) ?: return
        fun offer(page: JSONObject, cached: Boolean) {
            val event = BridgeEvent.TAP_CONTEXT.message().put(BridgeField.MESSAGE_ID, id)
                .put(BridgeField.MESSAGES, page.getJSONArray("messages")).put(BridgeField.CACHED, cached)
            if (page.has("hasNewer")) event.put(BridgeField.HAS_NEWER, page.optBoolean("hasNewer"))
            activity.runOnUiThread {
                if (activity.bridge === this && tap == visit) send(event)
            }
        }
        Arrived.work.execute {
            if (tap == visit) runCatching { Arrived.preview(activity.filesDir, origin.toString(), id) }.getOrNull()?.let { offer(it, true) }
        }
        tapWork.execute {
            if (tap == visit) runCatching { Hub.tapContext(origin, id) }.getOrNull()?.let { offer(it, false) }
        }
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
        sendLive(BridgeEvent.NETWORK.message())
    }

    /** Version, the UnifiedPush distributors and whether Android lets them run in the background, and what can be opened. */
    private fun info(): JSONObject {
        val power = activity.getSystemService(PowerManager::class.java)
        val distributors = JSONArray()
        for (pkg in UnifiedPush.getDistributors(activity)) {
            distributors.put(JSONObject().put(BridgeField.PKG, pkg).put("label", activity.appLabel(pkg)).put("batteryOk", power.isIgnoringBatteryOptimizations(pkg)))
        }
        return BridgeEvent.INFO.message()
            .put(BridgeField.VERSION, activity.packageManager.getPackageInfo(activity.packageName, 0).versionName)
            .put(BridgeField.DISTRIBUTORS, distributors)
            .put(BridgeField.CURRENT, UnifiedPush.getAckDistributor(activity) ?: UnifiedPush.getSavedDistributor(activity) ?: JSONObject.NULL)
            .put(BridgeField.NOTIFICATIONS, activity.getSystemService(NotificationManager::class.java).areNotificationsEnabled())
            .put(BridgeField.OPENS, JSONArray(opensForSdk(android.os.Build.VERSION.SDK_INT)))
            .put(BridgeField.LINK_HOSTS, activity.links.selectedHosts()?.let { JSONArray(it) })
            .put(BridgeField.DEVICE, Device.access(activity))
    }

    /** To the page if one is listening, else dropped: for what is stale a moment later (the keyboard's height). */
    fun sendLive(o: JSONObject) = channel.sendLive(o)

    /** To the page, or held until it says hello. */
    fun send(o: JSONObject) = channel.send(o)
}
