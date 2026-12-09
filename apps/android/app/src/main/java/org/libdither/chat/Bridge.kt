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

/**
 * The page's side is packages/web/src/android.ts. Registered with an allowed-origin rule of the hub's origin only, so
 * no other page, frame or redirect target can post here; the check below repeats it. Runs on the main thread.
 */
class Bridge(private val activity: MainActivity, private val origin: Uri) : WebViewCompat.WebMessageListener {
    private var proxy: JavaScriptReplyProxy? = null
    private val queue = ArrayList<String>()

    override fun onPostMessage(view: WebView, message: WebMessageCompat, sourceOrigin: Uri, isMainFrame: Boolean, replyProxy: JavaScriptReplyProxy) {
        if (!isMainFrame || !Hub.sameOrigin(sourceOrigin, origin)) return
        val m = runCatching { JSONObject(message.data ?: return) }.getOrNull() ?: return
        when (m.optString("t")) {
            "hello" -> {
                // A new page (first load, or a reload for an update): it replaces the old one's channel, and says again
                // whether it keeps the keyboard's room itself.
                proxy = replyProxy
                activity.pageKeyboard = false
                activity.nativeCamera?.close()
                // What the old page played went with it.
                activity.onMedia(JSONObject().put("state", "none"))
                send(info())
                send(Push.status(activity))
                send(Uploads.state(activity))
                // What took the app down since a page last heard (Crashes.kt): the page posts it to the hub.
                Crashes.take(activity).takeIf { it.length() > 0 }?.let { send(JSONObject().put("t", "crashes").put("list", it)) }
                // What pushes brought since the hub last caught this app up (Arrived.kt): shown before it answers. Read
                // off the main thread; always sent, so the page knows there is nothing more to come.
                Arrived.work.execute {
                    val list = runCatching { Arrived.list(activity) }.getOrDefault(JSONArray())
                    activity.runOnUiThread { send(JSONObject().put("t", "arrived").put("list", list)) }
                }
                queue.forEach(replyProxy::postMessage)
                queue.clear()
            }
            "arrived.done" -> m.optLong("upTo").let { upTo -> Arrived.work.execute { runCatching { Arrived.done(activity, upTo) } } }
            "ready" -> activity.onPageTiming("content", m.optLong("ms"), m.optString("source"))
            "fresh" -> activity.onPageTiming("fresh from the hub", m.optLong("ms"), null)
            "probe" -> activity.onProbe(m.optLong("ms"), m.optLong("at"), m.optLong("origin"))
            "call" -> activity.onCall(m)
            "media" -> activity.onMedia(m)
            "audio.get" -> send(Audio.state(activity))
            "audio.set" -> {
                Audio.select(activity, m.optInt("id"))
                send(Audio.state(activity))
            }
            "push.register" -> activity.registerPush(m.optString("vapid"))
            "push.unregister" -> Push.unregister(activity)
            "push.status" -> send(Push.status(activity))
            "theme" -> activity.onTheme(m.optString("bg"))
            "hub.change" -> activity.changeHub()
            "open" -> activity.openForPage(m.optString("what"), m.optString("pkg").ifEmpty { null })
            "upload.pick" -> activity.pickUpload(m.optString("accountId"), m.optString("mode"))
            "upload.pause" -> UploadService.pause(activity)
            "upload.resume" -> activity.resumeUpload()
            "upload.forget" -> activity.forgetUpload()
            "upload.status" -> send(Uploads.state(activity))
            // The panel's photos and files (Device.kt): answered with the same `t` and the page's `rid`.
            "device.media" -> {
                val rid = m.opt("rid")
                Device.run(activity, { Device.media(activity, m.optString("album").ifEmpty { null }, m.optString("before").ifEmpty { null }, m.optInt("limit", 60).coerceIn(1, 300)) }) { send(it.put("t", "device.media").put("rid", rid)) }
            }
            "device.files" -> {
                val rid = m.opt("rid")
                Device.run(activity, { Device.files(activity, m.optString("path"), m.optString("q").ifEmpty { null }, m.optBoolean("recent")) }) { send(it.put("t", "device.files").put("rid", rid)) }
            }
            "device.mediaAccess" -> activity.askMediaAccess()
            "device.filesAccess" -> activity.askFilesAccess()
            "keyboard" -> activity.pageKeyboard = m.optBoolean("page") && android.os.Build.VERSION.SDK_INT >= 30
            "file" -> activity.openFileForPage(m.optString("url"), m.optString("name").ifEmpty { null }, m.optString("mime").ifEmpty { null })
            "notifications.clear" -> {
                val items = m.optJSONArray("items") ?: return
                for (i in 0 until items.length()) {
                    val item = items.optJSONObject(i) ?: continue
                    val tag = item.optString("tag").ifEmpty { continue }
                    val upTo = if (item.opt("upTo") is Number) item.getLong("upTo") else null
                    Notifications.clear(activity, tag, upTo)
                }
            }
            "locus" -> activity.onLocus(m.optString("conversationId").ifEmpty { null })
            // Native CameraX + Extensions overlay behind the transparent WebView (Camera.kt).
            "camera.open" -> activity.nativeCamera?.open(m)
            "camera.close" -> activity.nativeCamera?.close()
            "camera.rect" -> activity.nativeCamera?.setRect(m.optDouble("x"), m.optDouble("y"), m.optDouble("w"), m.optDouble("h"))
            "camera.mode" -> activity.nativeCamera?.setMode(m.optString("mode"))
            "camera.flip" -> activity.nativeCamera?.flip()
            "camera.flash" -> activity.nativeCamera?.setFlash(m.optString("flash"))
            "camera.torch" -> activity.nativeCamera?.setTorch(m.optBoolean("on"))
            "camera.zoom" -> activity.nativeCamera?.setZoom(m.optDouble("ratio", 1.0).toFloat())
            "camera.exposure" -> activity.nativeCamera?.setExposure(m.optInt("index", 0))
            "camera.focus" -> activity.nativeCamera?.focus(m.optDouble("x", -1.0).toFloat(), m.optDouble("y", -1.0).toFloat(), m.optBoolean("lock", false))
            "camera.settings" -> activity.nativeCamera?.updateSettings(m)
            "camera.shoot" -> activity.nativeCamera?.shoot(m)
            "camera.recordStart" -> activity.nativeCamera?.startRecording(m)
            "camera.recordPause" -> activity.nativeCamera?.pauseRecording()
            "camera.recordResume" -> activity.nativeCamera?.resumeRecording()
            "camera.recordStop" -> activity.nativeCamera?.stopRecording()
            "camera.system" -> activity.nativeCamera?.openSystemCamera()
        }
    }

    /** A distributor may have been installed meanwhile, or access to photos and files given: the page hears again on every return to the app. */
    fun resumed() {
        if (proxy != null) send(info())
    }

    /** After Android answered a permission request. */
    fun refresh() = resumed()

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
            .put("opens", JSONArray(listOf("app", "appInfo", "notifications", "notifications.clear", "file", "upload", "device", "camera") + (if (android.os.Build.VERSION.SDK_INT >= 30) listOf("keyboard") else emptyList())))
            .put("device", Device.access(activity))
    }

    /** To the page if one is listening, else dropped: for what is stale a moment later (the keyboard's height). */
    fun sendLive(o: JSONObject) {
        proxy?.postMessage(o.toString())
    }

    /** To the page, or held until it says hello. */
    fun send(o: JSONObject) {
        val s = o.toString()
        proxy?.postMessage(s) ?: queue.add(s)
    }
}
