package org.libdither.chat

import android.Manifest
import android.animation.ValueAnimator
import android.app.Activity
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.LocusId
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Process
import android.os.SystemClock
import android.provider.MediaStore
import android.provider.Settings
import android.text.InputType
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewTreeObserver
import android.view.WindowInsets
import android.view.WindowInsetsAnimation
import android.view.WindowInsetsController
import android.view.animation.AnimationUtils
import android.view.inputmethod.EditorInfo
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject
import org.unifiedpush.android.connector.UnifiedPush

/**
 * One WebView on the hub's own origin, so the page is the same app a browser gets: same origin, same service worker,
 * same storage, no CORS and no login. Around it, what a browser tab cannot do: runtime permissions, the file picker,
 * back through the page's history, a call that outlives the screen (CallService) and push (PushReceiver).
 */
class MainActivity : Activity() {
    companion object {
        const val EXTRA_HASH = "hash"
        /** Answer on a ring's notification (Notifications.ring): the call to join, for the page. */
        const val EXTRA_ANSWER = "answer"
        private const val TAG = "DitherStartup"
        private const val REQ_FILES = 1
        private const val REQ_ASK = 2
        private const val REQ_UPLOAD = 4
        private const val REQ_SYSTEM_CAM = 5

        /** The activity on screen, if any: a push for what the page is showing needs no notification. */
        @Volatile
        var resumed: MainActivity? = null

        /** The live activity, for messages from services. Main thread only. */
        var current: MainActivity? = null
        private var firstInProcess = true

        /**
         * Time to content, the same for any build of the page: the first frame with the app's layout in it (the
         * loading screen has none). docs/android.md compares builds with it.
         */
        private val PROBE = """(() => {
  if (window.top !== window || !window.DitherAndroid) return;
  const report = () => requestAnimationFrame(() => setTimeout(() => DitherAndroid.postMessage(JSON.stringify({ t: '${BridgeCommand.PROBE.tag}', ms: Math.round(performance.now()), at: Date.now(), origin: Math.round(performance.timeOrigin) }))));
  const seen = () => !!document.querySelector('#app > .app');
  document.addEventListener('DOMContentLoaded', () => {
    if (seen()) return report();
    const o = new MutationObserver(() => seen() && (o.disconnect(), report()));
    // Preact may turn the loading screen's div into the layout's by changing its class: watch both.
    o.observe(document.getElementById('app') || document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  });
})();"""
    }

    private lateinit var root: FrameLayout
    private var web: WebView? = null
    private var webPaused = false
    var bridge: Bridge? = null
        private set
    var nativeCamera: NativeCamera? = null
        private set
    private var networkWatch: NetworkWatch? = null
    private var started = false
    private var systemCamCallback: ((Boolean) -> Unit)? = null
    internal val links by lazy { Links(this) }
    internal val incoming = IncomingShare(this)
    private var hub: Uri? = null
    private var fallbackHub: Uri? = null
    private var usingFallback = false
    private var pendingHash: String? = null
    private var bg = 0
    private var files: ValueCallback<Array<Uri>>? = null
    /** Where the camera app is writing the photo a page's `capture` input asked for. */
    private var captured: Uri? = null
    private var mediaRequest: PermissionRequest? = null
    private val createdAt = SystemClock.uptimeMillis()
    private val cold = firstInProcess.also { firstInProcess = false }
    private var drawnReported = false
    private var loadAt = 0L
    var callActive = false
        private set
    /** The page plays something (MediaService.kt): like a call, it keeps running in the background. */
    private var mediaPlaying = false
    private var notifyAsked = false
    private var backCallback: Any? = null
    /** The system splash stays up until the page has drawn its own sphere in the same place, or for 1.5 s at most. */
    private var splashHeld = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        current = this
        Crashes.install(this)
        Crashes.collectExits(this)
        Notifications.channels(this)
        bg = Hub.prefs(this).getInt("bg", getColor(R.color.app_bg))
        window.setBackgroundDrawable(ColorDrawable(bg))
        root = FrameLayout(this).apply { setBackgroundColor(bg) }
        setContentView(root)
        edgeToEdge()
        lightBars(isLight(bg))
        registerBack()
        holdSplash()
        hub = Hub.origin(this)
        nativeCamera = NativeCamera(this)
        networkWatch = NetworkWatch(this) { if (started) bridge?.networkChanged() }
        fallbackHub = Hub.fallback(this)?.takeUnless { Hub.sameOrigin(it, hub) }
        usingFallback = false
        val h = hub
        if (h == null) showSetup(null, null, null) else showWeb(h, hashFrom(intent))
        // Only a fresh tap answers: an activity brought back after Android stopped the app comes with the intent it
        // first started from, Answer and all, and answering that again called the other side anew.
        if (savedInstanceState == null) {
            when {
                isShare(intent) -> incoming.receive(intent)
                intent.data != null -> links.receive(intent)
                else -> answerFrom(intent)
            }
        }
    }

    /**
     * Answer on a ring: the ring stops here at once and the page joins the call (android.ts `call.answer`), held by the
     * bridge until a page that just started says hello. Its microphone prompt, if any, comes from the join as usual.
     */
    private fun answerFrom(i: Intent?) {
        val raw = i?.getStringExtra(EXTRA_ANSWER) ?: return
        // Once: a later recreation of the activity from the same intent must not join again. Removing the extra holds
        // only while this process lives; opening the app from Recents hands back the first intent, so that is no tap.
        i.removeExtra(EXTRA_ANSWER)
        if (i.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return
        val a = runCatching { JSONObject(raw) }.getOrNull() ?: return
        Notifications.cancel(this, a.optString("tag").ifEmpty { "call:${a.optString("call")}" })
        Log.i(TAG, "answering call ${a.optString("call")}")
        bridge?.send(BridgeEvent.CALL_ANSWER.message(a))
    }

    // ---------------------------------------------------------------- splash

    /**
     * Android 12+ shows res/drawable/splash_orb.xml dithering in, then this keeps it until the page is on screen: the
     * page starts with the same sphere at the same size and place (index.html), so the hand-over does not show.
     */
    private fun holdSplash() {
        if (Build.VERSION.SDK_INT < 31) return
        splashHeld = true
        val content = findViewById<View>(android.R.id.content)
        content.viewTreeObserver.addOnPreDrawListener(object : ViewTreeObserver.OnPreDrawListener {
            override fun onPreDraw(): Boolean {
                if (splashHeld && SystemClock.uptimeMillis() - createdAt < 1500) return false
                content.viewTreeObserver.removeOnPreDrawListener(this)
                return true
            }
        })
        // No exit animation of its own: what is under it already looks the same.
        splashScreen.setOnExitAnimationListener { it.remove() }
    }

    // ---------------------------------------------------------------- layout

    /**
     * Content between the system bars and above the keyboard; the bars themselves show the page's colour. A page that
     * keeps the keyboard's room itself (it says so: Bridge "keyboard") gets the whole height instead, and is told the
     * keyboard's height on every frame of its slide, so the message box rides on the keyboard and a panel can take
     * the keyboard's place without the box moving (docs/android.md "The keyboard").
     */
    private fun edgeToEdge() {
        if (Build.VERSION.SDK_INT < 30) return
        // Android 15 does this by itself for apps targeting it; 11 to 14 need asking.
        @Suppress("DEPRECATION") window.setDecorFitsSystemWindows(false)
        root.setOnApplyWindowInsetsListener { v, insets ->
            val page = pageKeyboard
            val i = insets.getInsets(WindowInsets.Type.systemBars() or (if (page) 0 else WindowInsets.Type.ime()) or WindowInsets.Type.displayCutout())
            v.setPadding(i.left, i.top, i.right, i.bottom)
            // While the keyboard slides, its final height arrives here first: the page hears the frames instead.
            if (page && imeSlide == null) sendIme(insets, true)
            imeEnd = imeHeight(insets)
            WindowInsets.CONSUMED
        }
        root.setWindowInsetsAnimationCallback(object : WindowInsetsAnimation.Callback(DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
            override fun onPrepare(animation: WindowInsetsAnimation) {
                if (animation.typeMask and WindowInsets.Type.ime() != 0) {
                    imeSlide = animation
                    imeTold = null
                }
            }

            override fun onProgress(insets: WindowInsets, running: MutableList<WindowInsetsAnimation>): WindowInsets {
                val a = imeSlide
                if (pageKeyboard && a != null) sendIme(insets, false, a)
                return insets
            }

            override fun onEnd(animation: WindowInsetsAnimation) {
                // One turned round halfway ends after the next has begun, which goes on.
                if (animation !== imeSlide) return
                imeSlide = null
                val w = root.rootWindowInsets ?: return
                if (pageKeyboard) sendIme(w, true)
            }
        })
    }

    /** The page keeps the keyboard's room itself. Each new page says so again; until then the app makes room. */
    var pageKeyboard = false
        set(v) {
            if (field == v) return
            field = v
            root.requestApplyInsets()
        }
    /** The keyboard's slide under way, and the height it ends at (px over the navigation bar). */
    private var imeSlide: WindowInsetsAnimation? = null
    private var imeEnd = 0
    /** The slide as the page last heard it; null before it has. */
    private var imeTold: ImeSlide.Told? = null

    @androidx.annotation.RequiresApi(30)
    private fun imeHeight(insets: WindowInsets) =
        Math.max(0, insets.getInsets(WindowInsets.Type.ime()).bottom - insets.getInsets(WindowInsets.Type.systemBars()).bottom)

    /**
     * The keyboard's height over the navigation bar, in the page's pixels; `done` once it stopped moving. During a
     * [slide], the height it will have by the time the page has drawn it (ImeSlide.kt); the first report has the rest
     * of the slide as well, which the page can then move with by itself.
     */
    private fun sendIme(insets: WindowInsets, done: Boolean, slide: WindowInsetsAnimation? = null) {
        val now = imeHeight(insets)
        val css = { px: Int -> Math.round(px / resources.displayMetrics.density * 10) / 10.0 }
        val m = BridgeEvent.IME.message().put(BridgeField.DONE, done)
        if (slide == null) m.put(BridgeField.H, css(now)) else {
            val frame = 1000f / (display?.refreshRate ?: 60f)
            val scale = animatorScale()
            val ms = Math.round(slide.durationMillis * scale).toLong()
            val ease = { t: Float -> slide.interpolator?.getInterpolation(t) ?: t }
            m.put(BridgeField.H, css(ImeSlide.ahead(now, imeEnd, slide.fraction, ms, ImeSlide.leadMs(imeEnd > now, frame), ease)))
            // The frame's own time, which the fraction was worked out for.
            val at = AnimationUtils.currentAnimationTimeMillis()
            val told = ImeSlide.Told(at - Math.round(slide.fraction * ms), imeEnd)
            val path = if (ImeSlide.changed(imeTold, told, frame)) ImeSlide.path(now, imeEnd, slide.fraction, ms, ease) else null
            if (path != null) {
                imeTold = told
                m.put(BridgeField.SLIDE, JSONObject()
                    .put(BridgeField.AT, System.currentTimeMillis() - (SystemClock.uptimeMillis() - at))
                    .put(BridgeField.MS, Math.round((1f - slide.fraction) * ms))
                    .put(BridgeField.PATH, JSONArray(path.map(css))))
            }
        }
        bridge?.sendLive(m)
    }

    /** How much slower or faster than they say the phone runs animations (a developer setting, battery saver). */
    private fun animatorScale(): Float =
        if (Build.VERSION.SDK_INT >= 33) ValueAnimator.getDurationScale()
        else Settings.Global.getFloat(contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f)

    private fun lightBars(light: Boolean) {
        if (Build.VERSION.SDK_INT < 30) return
        val mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
        window.insetsController?.setSystemBarsAppearance(if (light) mask else 0, mask)
    }

    private fun isLight(c: Int) = (Color.red(c) * 299 + Color.green(c) * 587 + Color.blue(c) * 114) / 1000 > 140

    /** The page's background, e.g. "rgb(20, 21, 27)": kept for the next launch's first frame. */
    fun onTheme(css: String) {
        val m = Regex("""rgba?\((\d+),\s*(\d+),\s*(\d+)""").find(css) ?: return
        val (r, g, b) = m.destructured
        val c = Color.rgb(r.toInt(), g.toInt(), b.toInt())
        if (c == bg) return
        bg = c
        Hub.prefs(this).edit().putInt("bg", c).apply()
        window.setBackgroundDrawable(ColorDrawable(c))
        root.setBackgroundColor(c)
        if (nativeCamera?.isOpen != true) web?.setBackgroundColor(c)
        lightBars(isLight(c))
    }

    /** Places the CameraX PreviewView behind the WebView and makes the WebView transparent so web controls render around it. */
    fun attachCameraBackdrop(v: View) {
        if (v.parent == null) root.addView(v, 0, FrameLayout.LayoutParams(-1, -1))
        web?.setBackgroundColor(Color.TRANSPARENT)
    }

    fun detachCameraBackdrop(v: View) {
        root.removeView(v)
        web?.setBackgroundColor(bg)
    }

    fun askForCamera(then: (Boolean) -> Unit) {
        val granted = { checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED }
        if (granted()) return then(true)
        ask(arrayOf(Manifest.permission.CAMERA)) { then(granted()) }
    }

    fun askForMic(then: (Boolean) -> Unit) {
        val granted = { checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED }
        if (granted()) return then(true)
        ask(arrayOf(Manifest.permission.RECORD_AUDIO)) { then(granted()) }
    }

    fun launchSystemCameraForResult(intent: Intent, then: (Boolean) -> Unit) {
        systemCamCallback = then
        try {
            @Suppress("DEPRECATION")
            startActivityForResult(intent, REQ_SYSTEM_CAM)
        } catch (e: ActivityNotFoundException) {
            systemCamCallback = null
            then(false)
        }
    }

    override fun dispatchKeyEvent(event: android.view.KeyEvent): Boolean {
        if (nativeCamera?.isOpen == true && (event.keyCode == android.view.KeyEvent.KEYCODE_VOLUME_UP || event.keyCode == android.view.KeyEvent.KEYCODE_VOLUME_DOWN)) {
            if (event.action == android.view.KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
                bridge?.send(BridgeEvent.CAMERA_KEY.message().put(BridgeField.KEY, "shutter"))
            }
            return true
        }
        return super.dispatchKeyEvent(event)
    }

    /** Tells the system which conversation is on screen (API 30+), including people views without `/c/<id>` in the URL. */
    fun onLocus(conv: String?) {
        if (Build.VERSION.SDK_INT >= 30) setLocusContext(conv?.let { LocusId(Notifications.shortcutId(it)) }, null)
    }

    // ---------------------------------------------------------------- the page

    private fun showWeb(origin: Uri, hash: String?) {
        links.loading()
        dropWeb()
        hub = origin
        pendingHash = hash
        val b = Bridge(this, origin)
        b.prefetchTap(hash)
        val w = WebView(this)
        w.setBackgroundColor(bg)
        w.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            // Call audio and notification sounds start without a tap.
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = false
            setSupportMultipleWindows(false)
        }
        w.webViewClient = Client()
        w.webChromeClient = Chrome()
        w.setDownloadListener { url, _, disposition, mime, _ ->
            val u = Uri.parse(url)
            if (HubFiles.isHubFile(u, hub)) HubFiles.open(this, u, null, mime, disposition) else openExternal(u)
        }
        // Only the hub's origin gets the bridge: a page it links to never sees DitherAndroid at all.
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(w, "DitherAndroid", setOf(origin.toString()), b)
            bridge = b
            if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) WebViewCompat.addDocumentStartJavaScript(w, PROBE, setOf(origin.toString()))
        } else Log.w(TAG, "this WebView has no WebMessageListener: calls and push stay off")
        root.addView(w, FrameLayout.LayoutParams(-1, -1))
        web = w
        loadAt = SystemClock.uptimeMillis()
        w.loadUrl("$origin/" + (hash?.let { "#$it" } ?: ""))
    }

    private fun dropWeb() {
        val w = web ?: return
        web = null
        webPaused = false
        bridge = null
        root.removeView(w)
        w.destroy()
    }

    private fun isAppPath(path: String?) = path.isNullOrEmpty() || path == "/" || path == "/index.html"

    private inner class Client : WebViewClient() {
        // The phone's photos and files for the panel, at the hub's origin under a private path (Device.kt).
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? = Device.serve(this@MainActivity, hub, request.url)

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val u = request.url
            if (Hub.sameOrigin(u, hub) && isAppPath(u.path)) return false
            // The hub's own files are downloaded and offered to the apps that open them; links out of the app go to the system.
            if (HubFiles.isHubFile(u, hub)) HubFiles.open(this@MainActivity, u, null, null) else openExternal(u)
            return true
        }

        override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
            if (view == web) links.loading()
        }

        override fun onPageCommitVisible(view: WebView, url: String?) {
            splashHeld = false
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (!request.isForMainFrame) return
            // Primary hub unreachable (e.g. tunnel outage): switch automatically to the configured fallback origin.
            val fb = fallbackHub
            if (!usingFallback && fb != null) {
                Log.w(TAG, "primary hub unreachable (${error.description}); falling back to $fb")
                usingFallback = true
                showWeb(fb, pendingHash)
                return
            }
            // Once the service worker holds the shell this does not happen offline; before that it can.
            showSetup(Hub.origin(this@MainActivity)?.toString(), Hub.fallback(this@MainActivity)?.toString(), "Could not open the hub: ${error.description}")
        }

        override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
            // Opening a conversation clears its notification, as the service worker does in a browser (off the UI thread).
            val conv = Regex("""#/.*?/?c/([\w-]+)""").find(url ?: "")?.groupValues?.get(1)
            conv?.let { Notifications.clearAsync(this@MainActivity, it) }
            // A request opened: its row on the list goes the same way.
            Regex("""#/requests/([\w-]+)""").find(url ?: "")?.groupValues?.get(1)?.let { Notifications.clearAsync(this@MainActivity, "request:$it") }
            // And tells the system which conversation is on screen, the one its shortcut and notification name.
            onLocus(conv)
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            Log.w(TAG, "renderer gone (crashed: ${detail.didCrash()}), reloading")
            if (detail.didCrash()) Crashes.rendererCrashed(this@MainActivity)
            if (view == web) {
                web = null
                bridge = null
                root.removeView(view)
                view.destroy()
                hub?.let { showWeb(it, null) }
            } else view.destroy()
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onPermissionRequest(request: PermissionRequest) {
            Log.i(TAG, "page asks for ${request.resources.joinToString()}")
            runOnUiThread {
                if (!Hub.sameOrigin(request.origin, hub)) return@runOnUiThread request.deny()
                val needed = request.resources.mapNotNull(::permissionFor).filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
                if (needed.isEmpty()) grantGranted(request)
                else {
                    mediaRequest?.deny()
                    mediaRequest = request
                    ask(needed.distinct().toTypedArray(), still = { mediaRequest == request }) {
                        if (mediaRequest == request) {
                            mediaRequest = null
                            grantGranted(request)
                        }
                        // A call already running takes the microphone type now that it may.
                        CallService.permissionsChanged()
                    }
                }
            }
        }

        override fun onPermissionRequestCanceled(request: PermissionRequest) {
            Log.i(TAG, "page's request for ${request.resources.joinToString()} cancelled")
            if (mediaRequest == request) mediaRequest = null
        }

        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            files?.onReceiveValue(null)
            files = callback
            captured = null
            val intent = chooserIntent(params)
            try {
                startActivityForResult(intent, REQ_FILES)
            } catch (e: Exception) {
                // No app for it, or the camera app refused us: the plain picker, else nothing.
                Log.w(TAG, "could not open ${intent.action}", e)
                captured = null
                val plain = params.createIntent().putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
                try {
                    if (intent.action == plain.action) throw e
                    startActivityForResult(plain, REQ_FILES)
                } catch (e: Exception) {
                    files = null
                    callback.onReceiveValue(null)
                }
            }
            return true
        }

        override fun onConsoleMessage(m: ConsoleMessage): Boolean {
            // Release builds keep only the app's own timing lines, never what a page logs about messages.
            val debuggable = applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0
            if (debuggable || m.message().startsWith("[dither]")) Log.i("DitherWeb", "${m.messageLevel()}: ${m.message()}")
            return true
        }
    }

    /**
     * What the page's file input asks for (docs/uploads.md, "On a phone"). WebView's own intent keeps only the first
     * of its types and ignores `capture`, so an input for photos and videos would offer photos alone. Instead:
     * - `capture` on an image input: the camera app, writing to a file of ours (Captures). Only with the camera
     *   allowed, since Android refuses that intent to an app that declares CAMERA without holding it; a page asks
     *   for this after the camera was refused, so then it is the photo picker.
     * - Photos and videos: the system photo picker (Android 13+), which reads them without any permission of ours.
     *   Before 13, the documents picker for both kinds.
     * - Anything else: WebView's own, several at once where the input allows.
     */
    private fun chooserIntent(params: WebChromeClient.FileChooserParams): Intent {
        val multiple = params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE
        val types = params.acceptTypes.flatMap { it.split(',') }.map { it.trim().lowercase() }.filter { it.isNotEmpty() }
        val images = types.isNotEmpty() && types.all { it.startsWith("image/") }
        val videos = types.isNotEmpty() && types.all { it.startsWith("video/") }
        val media = types.isNotEmpty() && types.all { it.startsWith("image/") || it.startsWith("video/") }
        if (params.isCaptureEnabled && images && checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            val uri = Captures.newPhoto(this)
            captured = uri
            return Intent(MediaStore.ACTION_IMAGE_CAPTURE)
                .putExtra(MediaStore.EXTRA_OUTPUT, uri)
                .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        if (media && Build.VERSION.SDK_INT >= 33) {
            return Intent(MediaStore.ACTION_PICK_IMAGES).apply {
                if (images) type = "image/*" else if (videos) type = "video/*"
                if (multiple) putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX, MediaStore.getPickImagesMaxLimit())
            }
        }
        if (media) {
            return Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
                .putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
                .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
        }
        return params.createIntent().putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
    }

    private fun permissionFor(resource: String) = when (resource) {
        PermissionRequest.RESOURCE_AUDIO_CAPTURE -> Manifest.permission.RECORD_AUDIO
        PermissionRequest.RESOURCE_VIDEO_CAPTURE -> Manifest.permission.CAMERA
        else -> null
    }

    /** Grants what Android allowed, refuses the rest (protected media, MIDI: the app uses neither). */
    private fun grantGranted(request: PermissionRequest) {
        val ok = request.resources.filter { r -> permissionFor(r)?.let { checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED } == true }
        if (ok.isEmpty()) request.deny() else request.grant(ok.toTypedArray())
    }

    /**
     * One permission prompt at a time. Android shows one request and answers a second made meanwhile at once, with
     * nothing granted: a call asks for the microphone (the page) and for notifications (onCall) in the same moment, and
     * the microphone's answer was lost that way.
     */
    private class Ask(val perms: Array<String>, val still: () -> Boolean, val then: () -> Unit)
    private val asks = ArrayDeque<Ask>()
    private var asking: (() -> Unit)? = null

    /** `still`: whether the prompt is wanted when its turn comes (the page may have given up on its request). */
    private fun ask(perms: Array<String>, still: () -> Boolean = { true }, then: () -> Unit) {
        asks.addLast(Ask(perms, still, then))
        if (asking == null) nextAsk()
    }

    private fun nextAsk() {
        val a = asks.removeFirstOrNull() ?: return
        val perms = a.perms
        val then = a.then
        if (!a.still()) return nextAsk()
        // Granted while it waited (the same permission asked twice): no prompt.
        if (perms.all { checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }) {
            then()
            return nextAsk()
        }
        asking = then
        Log.i(TAG, "asking for ${perms.joinToString()}")
        requestPermissions(perms, REQ_ASK)
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        if (requestCode != REQ_ASK) return
        Log.i(TAG, "answered: ${permissions.zip(grantResults.toList()).joinToString { (p, r) -> "$p=${r == PackageManager.PERMISSION_GRANTED}" }.ifEmpty { "nothing (cancelled)" }}")
        val then = asking
        asking = null
        then?.invoke()
        nextAsk()
    }

    /** The gallery for the panel (Device.kt): Android's own question, all photos or the ones picked. Asking again changes the pick. */
    fun askMediaAccess() = runOnUiThread { ask(Device.mediaPermissions()) { bridge?.refresh() } }

    /** Folders for the panel: "All files access" is a switch in Settings (Android 11+); the page hears on return. */
    fun askFilesAccess() {
        if (Build.VERSION.SDK_INT < 30) return runOnUiThread { ask(arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)) { bridge?.refresh() } }
        try {
            startActivity(Intent(android.provider.Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION, Uri.parse("package:$packageName")))
        } catch (e: ActivityNotFoundException) {
            startActivity(Intent(android.provider.Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION))
        }
    }

    fun ensureNotifications(then: (Boolean) -> Unit) {
        val granted = { Build.VERSION.SDK_INT < 33 || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED }
        if (granted()) return then(true)
        ask(arrayOf(Manifest.permission.POST_NOTIFICATIONS)) { then(granted()) }
    }

    @Deprecated("Activity result API", level = DeprecationLevel.WARNING)
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode == REQ_UPLOAD) return onUploadPicked(resultCode, data)
        if (requestCode == REQ_SYSTEM_CAM) {
            val cb = systemCamCallback
            systemCamCallback = null
            cb?.invoke(resultCode == RESULT_OK)
            return
        }
        if (requestCode != REQ_FILES) return super.onActivityResult(requestCode, resultCode, data)
        val cb = files ?: return
        files = null
        val photo = captured
        captured = null
        // The camera app wrote to our file and says nothing more.
        val picked = if (photo != null) photo.takeIf { resultCode == RESULT_OK && Captures.taken(this, it) }?.let { arrayOf(it) }
        else if (resultCode != RESULT_OK || data == null) null
        else data.clipData?.let { c -> Array(c.itemCount) { c.getItemAt(it).uri } } ?: data.data?.let { arrayOf(it) }
        cb.onReceiveValue(picked)
    }

    private fun openExternal(u: Uri) = links.external(u)

    // ---------------------------------------------------------------- back

    /**
     * Back walks the page's history (its routes, sheets and panels push entries); at the start the app goes to the
     * background, kept alive so the next open is instant. Decided at the press: WebView does not report the page's
     * hash and pushState entries through doUpdateVisitedHistory, so registering only while canGoBack() misses them.
     */
    private fun back() {
        val w = web
        if (w != null && w.canGoBack()) w.goBack() else moveTaskToBack(true)
    }

    private fun registerBack() {
        if (Build.VERSION.SDK_INT < 33 || backCallback != null) return
        val cb = OnBackInvokedCallback { back() }
        onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, cb)
        backCallback = cb
    }

    @Deprecated("Before Android 13", level = DeprecationLevel.WARNING)
    override fun onBackPressed() = back()

    // ---------------------------------------------------------------- lifecycle

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (isShare(intent)) {
            links.clear()
            setIntent(intent)
            return incoming.receive(intent)
        }
        if (intent.data != null) return links.receive(intent)
        setIntent(intent)
        val hash = hashFrom(intent)
        if (hash != null) {
            links.clear()
            val b = bridge
            if (b != null) {
                if (webPaused) {
                    web?.onResume()
                    webPaused = false
                }
                b.send(BridgeEvent.OPEN.message().put(BridgeField.HASH, hash))
                b.prefetchTap(hash)
            } else hub?.let { showWeb(it, hash) }
        }
        answerFrom(intent)
    }

    private fun isShare(i: Intent) = i.action == Intent.ACTION_SEND || i.action == Intent.ACTION_SEND_MULTIPLE

    private fun hashFrom(i: Intent) = if (isShare(i) || i.data != null) null else i.getStringExtra(EXTRA_HASH)?.takeIf { it.startsWith("/") }

    override fun onStart() {
        super.onStart()
        started = true
        networkWatch?.start()
    }

    override fun onResume() {
        super.onResume()
        resumed = this
        web?.onResume()
        webPaused = false
        nativeCamera?.onHostResume()
        bridge?.resumed()
        UploadService.resumeIfStopped(this)
    }

    override fun onPause() {
        super.onPause()
        resumed = null
        nativeCamera?.onHostPause()
        // The hub's session cookie to disk now, so the app's own requests (Hub.authorize) and the next start have it.
        runCatching { CookieManager.getInstance().flush() }
        // A call, or something playing, keeps the page running. Otherwise pause what can be (animations, sensors); JS
        // and the socket go on.
        if (!callActive && !mediaPlaying) {
            web?.onPause()
            webPaused = true
        }
    }

    override fun onStop() {
        started = false
        networkWatch?.stop()
        super.onStop()
    }

    override fun onDestroy() {
        links.clear()
        if (current == this) current = null
        networkWatch?.stop()
        nativeCamera?.close()
        // The page that played or held a call is gone with this activity (swiped from Recents): so are their services.
        MediaService.stop(this)
        CallService.stop(this)
        dropWeb()
        super.onDestroy()
    }

    // ---------------------------------------------------------------- from the page

    /** What the page says it painted from (`ready`) and when the hub's own data arrived (`fresh`). */
    fun onPageTiming(what: String, pageMs: Long, source: String?) {
        Log.i(TAG, "$what${source?.let { " from the $it" } ?: ""}: ${pageMs} ms after the page started")
    }

    /** The first frame with content (PROBE). `at` and `origin` are the page's wall clock: when it posted, when it started. */
    fun onProbe(pageMs: Long, at: Long, origin: Long) {
        val now = SystemClock.uptimeMillis()
        val kind = if (cold && !drawnReported) "cold" else "warm"
        val toWall = System.currentTimeMillis() - now
        val proc = Process.getStartUptimeMillis()
        Log.i(TAG, "probe content ($kind): ${now - proc} ms after process start, ${now - createdAt} ms after onCreate, ${pageMs} ms after the page started" +
            " (page started ${origin - toWall - proc} ms after process start, loadUrl at ${loadAt - proc}; posted ${at - toWall - proc}, delivered ${now - (at - toWall)} ms later)")
        if (!drawnReported) {
            drawnReported = true
            reportFullyDrawn()
            // Warm CameraX + Extensions after first content frame so opening the camera is instant without hurting cold start.
            NativeCamera.warmUp(this)
        }
    }

    fun onCall(m: JSONObject) {
        val active = m.optBoolean("active")
        callActive = active
        if (!active) notifyAsked = false
        // During a call the renderer keeps its priority with the screen off, so Android does not reclaim it first.
        keepRenderer()
        CallService.update(this, m)
        // Android 13+ hides a foreground service's notification without this, and with it the hang-up button.
        // A notification posted before the grant stays hidden, so post it again after. Asked once a call is live: by
        // then the page has its microphone, and a prompt up while the page asks for it made the WebView cancel the
        // page's request, which then never got an answer and held the call at Connecting. Once a call: a refusal is
        // an answer, and the page tells every change of phase and mute.
        if (active && m.optString("phase") == "live" && !notifyAsked) {
            notifyAsked = true
            ensureNotifications { granted -> if (granted && callActive) CallService.permissionsChanged() }
        }
    }

    /** What the page plays changed (packages/web/src/nowplaying.ts): `playing`, `paused` or `none`. */
    fun onMedia(m: JSONObject) {
        mediaPlaying = m.optString("state") == "playing"
        keepRenderer()
        MediaService.update(this, m)
    }

    private fun keepRenderer() {
        web?.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, !(callActive || mediaPlaying))
    }

    fun changeHub() {
        incoming.clear()
        showSetup(Hub.origin(this)?.toString(), Hub.fallback(this)?.toString(), null)
    }

    // ---------------------------------------------------------------- history uploads (Uploads.kt)

    private var uploadFor: Pair<String, String>? = null

    /** The system picker for an upload that goes on with the app closed: files ("files"), or a whole folder ("folder"). */
    fun pickUpload(accountId: String, mode: String) {
        val b = bridge ?: return
        if (accountId.isEmpty()) return
        if (Uploads.load(this)?.state == "running") return b.send(BridgeEvent.UPLOAD_ERROR.message().put(BridgeField.ERROR, "An upload is already running."))
        val i = if (mode == "folder") Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
        else Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        uploadFor = accountId to mode
        try {
            @Suppress("DEPRECATION")
            startActivityForResult(i, REQ_UPLOAD)
        } catch (e: ActivityNotFoundException) {
            uploadFor = null
            b.send(BridgeEvent.UPLOAD_ERROR.message().put(BridgeField.ERROR, "This phone has no file picker."))
        }
    }

    private fun onUploadPicked(resultCode: Int, data: Intent?) {
        val (account, mode) = uploadFor ?: return
        uploadFor = null
        val uris = if (resultCode != RESULT_OK || data == null) emptyList()
        else data.clipData?.let { c -> List(c.itemCount) { c.getItemAt(it).uri } } ?: listOfNotNull(data.data)
        if (uris.isEmpty()) return bridge?.send(BridgeEvent.UPLOAD_ERROR.message().put(BridgeField.ERROR, "cancelled")) ?: Unit
        bridge?.send(BridgeEvent.UPLOAD.message().put(BridgeField.STATE, "listing").put(BridgeField.ACCOUNT_ID, account))
        Uploads.begin(this, account, if (mode == "folder") emptyList() else uris, if (mode == "folder") uris[0] else null)
        // Without notifications Android still runs the upload; it only can't show how far it got.
        ensureNotifications { }
    }

    fun resumeUpload() {
        val j = Uploads.load(this) ?: return
        if (j.state == "error") return
        j.state = "running"
        Uploads.save(this, j)
        UploadService.start(this)
    }

    /** Stop and forget the upload on this phone. What the hub has of it stays there, to delete or carry on from. */
    fun forgetUpload() {
        UploadService.pause(this)
        Uploads.clear(this)
        getSystemService(android.app.NotificationManager::class.java).cancel(UploadService.OUTCOME)
        bridge?.send(Uploads.state(this))
    }

    /** A file from a message, with the name and type the page knows. Only the hub's own files. */
    fun openFileForPage(url: String, name: String?, mime: String?) {
        val h = hub ?: return
        val u = runCatching { Uri.parse(java.net.URL(java.net.URL(h.toString()), url).toString()) }.getOrNull() ?: return
        if (HubFiles.isHubFile(u, hub)) HubFiles.open(this, u, name, mime)
    }

    fun registerPush(vapid: String, rid: Any? = null) {
        val b = bridge ?: return
        ensureNotifications { granted ->
            if (!granted) return@ensureNotifications b.send(BridgeContract.withRid(Push.error("Notifications are off for this app. Allow them in Android's settings, then try again."), rid))
            Push.vapid = vapid.ifEmpty { null }
            UnifiedPush.tryUseCurrentOrDefaultDistributor(this) { ok ->
                runOnUiThread {
                    if (ok) {
                        Push.addPendingRegisterRid(rid)
                        return@runOnUiThread Push.register(this)
                    }
                    val all = UnifiedPush.getDistributors(this)
                    when (all.size) {
                        0 -> b.send(BridgeContract.withRid(Push.error("No UnifiedPush distributor is installed. Install one, such as ntfy, and try again."), rid))
                        1 -> UnifiedPush.saveDistributor(this, all[0]).also {
                            Push.addPendingRegisterRid(rid)
                            Push.register(this)
                        }
                        else -> AlertDialog.Builder(this)
                            .setTitle("Push through")
                            .setItems(all.map(::appLabel).toTypedArray()) { _, i ->
                                UnifiedPush.saveDistributor(this, all[i])
                                Push.addPendingRegisterRid(rid)
                                Push.register(this)
                            }
                            .setOnCancelListener { b.send(BridgeContract.withRid(Push.error("No distributor picked."), rid)) }
                            .show()
                    }
                }
            }
        }
    }

    /** What the push settings can send the user to: the distributor, its App info (battery use), or this app's notifications. */
    fun openForPage(what: String, pkg: String?) {
        val i = when (what) {
            "app" -> pkg?.let { packageManager.getLaunchIntentForPackage(it) }
            "appInfo" -> pkg?.let { Intent(android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$it")) }
            "links" -> if (Build.VERSION.SDK_INT >= 31) Intent(android.provider.Settings.ACTION_APP_OPEN_BY_DEFAULT_SETTINGS, Uri.parse("package:$packageName")) else null
            "notifications" -> Intent(android.provider.Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(android.provider.Settings.EXTRA_APP_PACKAGE, packageName)
            else -> null
        } ?: return
        try {
            startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (e: ActivityNotFoundException) {
            Log.w(TAG, "cannot open $what for $pkg", e)
        }
    }

    fun appLabel(pkg: String): String =
        runCatching { packageManager.getApplicationLabel(packageManager.getApplicationInfo(pkg, 0)).toString() }.getOrDefault(pkg)

    // ---------------------------------------------------------------- first run

    private fun showSetup(prefill: String?, prefillFallback: String?, error: String?) {
        splashHeld = false
        links.unavailable()
        ConversationShortcuts.sync(this, JSONArray())
        dropWeb()
        root.removeAllViews()
        val dp = { v: Int -> TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt() }
        val fg = Color.rgb(230, 230, 240)
        val col = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(28), dp(28), dp(28), dp(28))
        }
        fun text(s: String, size: Float, color: Int) = TextView(this).apply {
            this.text = s
            textSize = size
            setTextColor(color)
            setPadding(0, 0, 0, dp(12))
        }
        col.addView(text("dither-chat", 26f, fg))
        col.addView(text("The address of your hub, as you open it in a browser. https is needed for calls and the offline start.", 15f, Color.rgb(160, 162, 180)))
        val input = EditText(this).apply {
            hint = "https://chat.example.net"
            setText(prefill ?: "")
            setTextColor(fg)
            setHintTextColor(Color.rgb(110, 112, 130))
            isSingleLine = true
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            imeOptions = EditorInfo.IME_ACTION_NEXT
        }
        col.addView(input)
        col.addView(text("Fallback address (optional, e.g. your tailnet address when the primary is unreachable).", 13f, Color.rgb(140, 142, 160)).apply { setPadding(0, dp(12), 0, dp(4)) })
        val fallbackInput = EditText(this).apply {
            hint = "https://chat-backup.example.net"
            setText(prefillFallback ?: "")
            setTextColor(fg)
            setHintTextColor(Color.rgb(110, 112, 130))
            isSingleLine = true
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            imeOptions = EditorInfo.IME_ACTION_GO
        }
        col.addView(fallbackInput)
        val status = text(error ?: "", 14f, Color.rgb(255, 120, 120)).apply { visibility = if (error == null) View.GONE else View.VISIBLE }
        col.addView(status)
        val go = Button(this).apply { text = if (error == null) "Connect" else "Try again" }
        val anyway = Button(this).apply { text = "Use it anyway"; visibility = View.GONE }
        col.addView(go)
        col.addView(anyway)
        root.addView(col, FrameLayout.LayoutParams(-1, -1))

        fun use(u: Uri, fb: Uri?, startOnFallback: Boolean = false) {
            val cleanFb = fb?.takeUnless { Hub.sameOrigin(it, u) }
            Hub.setOrigin(this, u)
            Hub.setFallback(this, cleanFb)
            fallbackHub = cleanFb
            usingFallback = startOnFallback && cleanFb != null
            val target = if (usingFallback) cleanFb!! else u
            hub = target
            root.removeAllViews()
            showWeb(target, null)
        }
        fun connect() {
            val u = Hub.normalize(input.text.toString())
            if (u == null) {
                status.text = "That is not an address."
                status.visibility = View.VISIBLE
                return
            }
            val rawFb = fallbackInput.text.toString().trim()
            val fb = if (rawFb.isEmpty()) null else Hub.normalize(rawFb)
            if (rawFb.isNotEmpty() && fb == null) {
                status.text = "The fallback address is not valid."
                status.visibility = View.VISIBLE
                return
            }
            go.isEnabled = false
            status.text = "Checking $u …"
            status.visibility = View.VISIBLE
            Thread {
                val result = runCatching { probe(u) }.getOrElse { it.message ?: it.toString() }
                val fbResult = if (result != null && fb != null) runCatching { probe(fb) }.getOrElse { it.message ?: it.toString() } else null
                runOnUiThread {
                    go.isEnabled = true
                    if (result == null) return@runOnUiThread use(u, fb, false)
                    if (fb != null && fbResult == null) return@runOnUiThread use(u, fb, true)
                    status.text = "Could not reach $u: $result"
                    anyway.visibility = View.VISIBLE
                    anyway.setOnClickListener { use(u, fb, false) }
                }
            }.start()
        }
        go.setOnClickListener { connect() }
        fallbackInput.setOnEditorActionListener { _, id, _ -> (id == EditorInfo.IME_ACTION_GO).also { if (it) connect() } }
    }

    /** null when the hub answers its health check. */
    private fun probe(u: Uri): String? {
        val conn = java.net.URL("$u/api/health").openConnection() as java.net.HttpURLConnection
        conn.connectTimeout = 8000
        conn.readTimeout = 8000
        return try {
            if (conn.responseCode == 200 && JSONObject(conn.inputStream.bufferedReader().readText()).optBoolean("ok")) null
            else "it answered ${conn.responseCode}"
        } finally {
            conn.disconnect()
        }
    }
}
