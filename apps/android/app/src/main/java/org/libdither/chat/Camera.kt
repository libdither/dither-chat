package org.libdither.chat

import android.Manifest
import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Environment
import android.provider.MediaStore
import android.util.Log
import android.util.Size
import android.view.OrientationEventListener
import android.view.Surface
import android.view.View
import android.widget.FrameLayout
import androidx.camera.core.AspectRatio
import androidx.camera.core.Camera
import androidx.camera.core.CameraControl
import androidx.camera.core.CameraInfo
import androidx.camera.core.CameraSelector
import androidx.camera.core.FocusMeteringAction
import androidx.camera.core.ImageCapture
import androidx.camera.core.ImageCaptureException
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.AspectRatioStrategy
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.extensions.ExtensionMode
import androidx.camera.extensions.ExtensionsManager
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.video.FallbackStrategy
import androidx.camera.video.FileOutputOptions
import androidx.camera.video.MediaStoreOutputOptions
import androidx.camera.video.Quality
import androidx.camera.video.QualitySelector
import androidx.camera.video.Recorder
import androidx.camera.video.Recording
import androidx.camera.video.VideoCapture
import androidx.camera.video.VideoRecordEvent
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.math.abs
import kotlin.math.roundToInt

/** Pure helpers for the native camera, unit-tested on the JVM without a device. */
object CameraLogic {
    /** Clean lens zoom pills from the camera's real zoom ratio range (e.g. 0.5x, 1x, 2x, 5x). */
    fun zoomPresets(minRatio: Float, maxRatio: Float): List<Float> {
        if (maxRatio <= minRatio + 0.05f) return listOf(1f)
        val out = ArrayList<Float>()
        if (minRatio < 0.85f) {
            out.add(minRatio)
        }
        if (1f in minRatio..maxRatio) out.add(1f)
        for (p in listOf(2f, 5f)) {
            if (p <= maxRatio + 0.05f && out.none { abs(it - p) < 0.25f }) {
                out.add(p.coerceAtMost(maxRatio))
            }
        }
        if (out.size == 1 && maxRatio >= 1.5f) {
            out.add(((maxRatio.coerceAtMost(2f)) * 10f).roundToInt() / 10f)
        }
        return out
    }

    /** Mode tab order matching GrapheneOS Camera: extensions only when supported on the current lens. */
    fun modeOrder(availableExtensions: Set<String>): List<String> {
        val out = ArrayList<String>()
        if ("night" in availableExtensions) out.add("night")
        if ("portrait" in availableExtensions) out.add("portrait")
        out.add("photo")
        out.add("video")
        if ("hdr" in availableExtensions) out.add("hdr")
        if ("auto" in availableExtensions) out.add("auto")
        return out
    }

    /** Timestamp filename matching GrapheneOS Camera: IMG_yyyyMMdd_HHmmss.jpg / VID_yyyyMMdd_HHmmss.mp4. */
    fun captureFileName(prefix: String, epochMs: Long, seq: Int, ext: String): String {
        val fmt = SimpleDateFormat("yyyyMMdd_HHmmss", Locale.ROOT)
        val stamp = fmt.format(Date(epochMs))
        val suffix = if (seq > 0) "_$seq" else ""
        return "${prefix}_${stamp}${suffix}.$ext"
    }

    /** Clamps a CSS-pixel viewport rect from the WebView into physical view bounds. */
    fun clampRect(x: Double, y: Double, w: Double, h: Double, density: Float, maxW: Int, maxH: Int): IntArray {
        val left = (x * density).roundToInt().coerceIn(0, maxW)
        val top = (y * density).roundToInt().coerceIn(0, maxH)
        val width = (w * density).roundToInt().coerceIn(1, (maxW - left).coerceAtLeast(1))
        val height = (h * density).roundToInt().coerceIn(1, (maxH - top).coerceAtLeast(1))
        return intArrayOf(left, top, width, height)
    }

    /** Maps a 0..359 sensor orientation angle to the nearest Surface.ROTATION_* constant. */
    fun surfaceRotation(degrees: Int): Int = when {
        degrees < 0 -> Surface.ROTATION_0
        degrees in 45..134 -> Surface.ROTATION_270
        degrees in 135..224 -> Surface.ROTATION_180
        degrees in 225..314 -> Surface.ROTATION_90
        else -> Surface.ROTATION_0
    }
}

/**
 * Native CameraX + CameraX Extensions viewfinder mounted behind the transparent WebView (docs/uploads.md).
 *
 * The WebView renders all controls, mode tabs, zoom pills, settings drawer, and the live taken-photos strip around
 * and over this PreviewView, keeping the composer, uploads, and UI updates in web code while using the exact same
 * CameraX + OEM Extensions pipeline and DCIM/Camera MediaStore saving as GrapheneOS Camera.
 */
class NativeCamera(private val activity: MainActivity) {
    companion object {
        private const val TAG = "DitherCamera"
        private const val PREFS = "dither_camera"
        private val io = Executors.newSingleThreadExecutor()

        @Volatile
        private var warmedProvider: ProcessCameraProvider? = null

        @Volatile
        private var warmedExtensions: ExtensionsManager? = null

        /** Pre-warms CameraX + Extensions after the app draws its first frame so opening the camera is instant. */
        fun warmUp(context: Context) {
            val app = context.applicationContext
            val main = ContextCompat.getMainExecutor(app)
            val future = ProcessCameraProvider.getInstance(app)
            future.addListener({
                val provider = runCatching { future.get() }.getOrNull() ?: return@addListener
                warmedProvider = provider
                val extFuture = ExtensionsManager.getInstanceAsync(app, provider)
                extFuture.addListener({
                    warmedExtensions = runCatching { extFuture.get() }.getOrNull()
                }, main)
            }, main)
        }
    }

    private class CamLifecycle : LifecycleOwner {
        val registry = LifecycleRegistry(this)
        override fun getLifecycle(): Lifecycle = registry
    }

    var isOpen = false
        private set

    private var lifecycle: CamLifecycle? = null
    private var backdrop: FrameLayout? = null
    private var previewView: PreviewView? = null
    private var provider: ProcessCameraProvider? = null
    private var extensions: ExtensionsManager? = null
    private var camera: Camera? = null
    private var imageCapture: ImageCapture? = null
    private var videoCapture: VideoCapture<Recorder>? = null
    private var recording: Recording? = null
    private var recordingState: String = "idle" // idle | recording | paused
    private var recStartMs: Long = 0L
    private var lastRecSendMs: Long = 0L
    private var pendingRecFile: File? = null
    private var pendingRecSavedGallery = true

    private var facing = CameraSelector.LENS_FACING_BACK
    private var mode = "photo" // photo | video | night | hdr | portrait | auto
    private var availableModes = listOf("photo", "video")
    private var flash = "auto" // auto | on | off
    private var torchOn = false
    private var aspect = "4:3" // 4:3 | 16:9
    private var photoQuality = "fast" // fast | quality
    private var videoQuality = "1080p" // 720p | 1080p | 4k
    private var stabilize = true
    private var mirrorFront = false
    private var saveGallery = true
    private var ultraHdr = true
    private var ultraHdrSupported = false
    private var canFlip = true
    private var canSnapshot = false
    private var hasFlash = false
    private var zoomRatio = 1f
    private var zoomMin = 1f
    private var zoomMax = 1f
    private var expIndex = 0
    private var expMin = 0
    private var expMax = 0
    private var expStep = 0f
    private var rotation = Surface.ROTATION_0
    private var lastShotSec = 0L
    private var shotSeq = 0
    private var shooting = false
    private var hostResumed = true
    private var pendingRect: DoubleArray? = null

    private var orientationListener: OrientationEventListener? = null

    // Hybrid fallback: launching the full GrapheneOS Camera app and auto-attaching new shots on return.
    private var systemCamSinceSec: Long? = null
    private var systemCamLastMediaId: Long = 0L
    private var systemCamCaptureUri: Uri? = null

    init {
        loadPrefs()
    }

    private fun loadPrefs() {
        val p = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        flash = p.getString("flash", "auto") ?: "auto"
        aspect = p.getString("aspect", "4:3") ?: "4:3"
        photoQuality = p.getString("photoQuality", "fast") ?: "fast"
        videoQuality = p.getString("videoQuality", "1080p") ?: "1080p"
        stabilize = p.getBoolean("stabilize", true)
        mirrorFront = p.getBoolean("mirrorFront", false)
        saveGallery = p.getBoolean("saveGallery", true)
        ultraHdr = p.getBoolean("ultraHdr", true)
    }

    private fun savePrefs() {
        activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putString("flash", flash)
            .putString("aspect", aspect)
            .putString("photoQuality", photoQuality)
            .putString("videoQuality", videoQuality)
            .putBoolean("stabilize", stabilize)
            .putBoolean("mirrorFront", mirrorFront)
            .putBoolean("saveGallery", saveGallery)
            .putBoolean("ultraHdr", ultraHdr)
            .apply()
    }

    fun open(opts: JSONObject) {
        if (opts.has("saveGallery")) saveGallery = opts.optBoolean("saveGallery", saveGallery)
        if (opts.has("mode")) mode = opts.optString("mode", mode).ifEmpty { "photo" }
        val r = opts.optJSONObject("rect")
        if (r != null) {
            pendingRect = doubleArrayOf(r.optDouble("x", 0.0), r.optDouble("y", 0.0), r.optDouble("w", 0.0), r.optDouble("h", 0.0))
        }
        if (activity.checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            activity.askForCamera { granted ->
                if (granted) startCamera()
                else send(BridgeEvent.CAMERA_ERROR.message().put(BridgeField.CODE, "denied").put(BridgeField.MESSAGE, "Camera permission is not allowed."))
            }
            return
        }
        startCamera()
    }

    private fun startCamera() {
        if (isOpen) {
            applyRect()
            sendState()
            return
        }
        isOpen = true
        hostResumed = MainActivity.resumed == activity
        val pv = PreviewView(activity).apply {
            // TextureView mode composites cleanly under a transparent WebView with no SurfaceView z-order issues.
            implementationMode = PreviewView.ImplementationMode.COMPATIBLE
            scaleType = PreviewView.ScaleType.FILL_CENTER
        }
        val bg = FrameLayout(activity).apply {
            setBackgroundColor(Color.BLACK)
            addView(pv, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT))
        }
        backdrop = bg
        previewView = pv
        activity.attachCameraBackdrop(bg)
        applyRect()

        val lc = CamLifecycle()
        lc.registry.handleLifecycleEvent(Lifecycle.Event.ON_CREATE)
        if (hostResumed) lc.registry.handleLifecycleEvent(Lifecycle.Event.ON_RESUME)
        lifecycle = lc

        orientationListener = object : OrientationEventListener(activity) {
            override fun onOrientationChanged(deg: Int) {
                if (deg == ORIENTATION_UNKNOWN) return
                val next = CameraLogic.surfaceRotation(deg)
                if (next != rotation) {
                    rotation = next
                    imageCapture?.targetRotation = next
                    videoCapture?.targetRotation = next
                }
            }
        }.also { if (it.canDetectOrientation()) it.enable() }

        val main = ContextCompat.getMainExecutor(activity)
        val cachedP = warmedProvider
        if (cachedP != null) {
            provider = cachedP
            val cachedE = warmedExtensions
            if (cachedE != null) {
                extensions = cachedE
                bind()
            } else {
                val ef = ExtensionsManager.getInstanceAsync(activity.applicationContext, cachedP)
                ef.addListener({
                    extensions = runCatching { ef.get() }.getOrNull()
                    warmedExtensions = extensions
                    if (isOpen) bind()
                }, main)
            }
            return
        }
        val pf = ProcessCameraProvider.getInstance(activity.applicationContext)
        pf.addListener({
            val p = runCatching { pf.get() }.getOrElse { e ->
                Log.w(TAG, "CameraProvider failed", e)
                if (isOpen) {
                    send(BridgeEvent.CAMERA_ERROR.message().put(BridgeField.CODE, "init").put(BridgeField.MESSAGE, e.message ?: "Could not open the camera."))
                    close()
                }
                return@addListener
            }
            provider = p
            warmedProvider = p
            val ef = ExtensionsManager.getInstanceAsync(activity.applicationContext, p)
            ef.addListener({
                extensions = runCatching { ef.get() }.getOrNull()
                warmedExtensions = extensions
                if (isOpen) bind()
            }, main)
        }, main)
    }

    fun close() {
        if (!isOpen) return
        isOpen = false
        stopRecordingInternal(discard = true)
        orientationListener?.disable()
        orientationListener = null
        runCatching { provider?.unbindAll() }
        camera = null
        imageCapture = null
        videoCapture = null
        lifecycle?.registry?.handleLifecycleEvent(Lifecycle.Event.ON_DESTROY)
        lifecycle = null
        backdrop?.let { activity.detachCameraBackdrop(it) }
        backdrop = null
        previewView = null
        pendingRect = null
        torchOn = false
        shooting = false
    }

    fun onHostResume() {
        hostResumed = true
        if (isOpen) lifecycle?.registry?.handleLifecycleEvent(Lifecycle.Event.ON_RESUME)
        checkSystemCameraReturn()
    }

    fun onHostPause() {
        hostResumed = false
        if (isOpen) {
            if (recordingState != "idle") stopRecordingInternal(discard = false)
            lifecycle?.registry?.handleLifecycleEvent(Lifecycle.Event.ON_PAUSE)
        }
    }

    fun setRect(x: Double, y: Double, w: Double, h: Double) {
        if (w <= 0 || h <= 0) return
        pendingRect = doubleArrayOf(x, y, w, h)
        applyRect()
    }

    private fun applyRect() {
        val pv = previewView ?: return
        val bg = backdrop ?: return
        val r = pendingRect ?: return
        val maxW = if (bg.width > 0) bg.width else activity.resources.displayMetrics.widthPixels
        val maxH = if (bg.height > 0) bg.height else activity.resources.displayMetrics.heightPixels
        val c = CameraLogic.clampRect(r[0], r[1], r[2], r[3], activity.resources.displayMetrics.density, maxW, maxH)
        val lp = FrameLayout.LayoutParams(c[2], c[3]).apply {
            leftMargin = c[0]
            topMargin = c[1]
        }
        pv.layoutParams = lp
    }

    // ---------------------------------------------------------------- binding

    private fun baseSelector(lens: Int) = CameraSelector.Builder().requireLensFacing(lens).build()

    private fun extensionCodeOf(m: String): Int = when (m) {
        "night" -> ExtensionMode.NIGHT
        "hdr" -> ExtensionMode.HDR
        "portrait" -> ExtensionMode.BOKEH
        "auto" -> ExtensionMode.AUTO
        else -> ExtensionMode.NONE
    }

    private fun detectModes(p: ProcessCameraProvider, base: CameraSelector): List<String> {
        val ext = extensions ?: return listOf("photo", "video")
        val found = HashSet<String>()
        for ((name, code) in listOf("night" to ExtensionMode.NIGHT, "portrait" to ExtensionMode.BOKEH, "hdr" to ExtensionMode.HDR, "auto" to ExtensionMode.AUTO)) {
            if (runCatching { ext.isExtensionAvailable(base, code) }.getOrDefault(false)) found.add(name)
        }
        return CameraLogic.modeOrder(found)
    }

    private fun bind() {
        val p = provider ?: return
        val lc = lifecycle ?: return
        val pv = previewView ?: return
        if (!isOpen) return

        val hasBack = runCatching { p.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA) }.getOrDefault(false)
        val hasFront = runCatching { p.hasCamera(CameraSelector.DEFAULT_FRONT_CAMERA) }.getOrDefault(false)
        canFlip = hasBack && hasFront
        if (facing == CameraSelector.LENS_FACING_BACK && !hasBack && hasFront) facing = CameraSelector.LENS_FACING_FRONT
        if (facing == CameraSelector.LENS_FACING_FRONT && !hasFront && hasBack) facing = CameraSelector.LENS_FACING_BACK

        val base = baseSelector(facing)
        availableModes = detectModes(p, base)
        if (mode !in availableModes) mode = "photo"

        val extCode = extensionCodeOf(mode)
        val selector = if (extCode != ExtensionMode.NONE && extensions != null) {
            runCatching { extensions!!.getExtensionEnabledCameraSelector(base, extCode) }.getOrDefault(base)
        } else base

        val ratio = if (mode == "video" || aspect == "16:9") AspectRatio.RATIO_16_9 else AspectRatio.RATIO_4_3
        val resSelector = ResolutionSelector.Builder()
            .setAspectRatioStrategy(AspectRatioStrategy(ratio, AspectRatioStrategy.FALLBACK_RULE_AUTO))
            .build()

        val preview = Preview.Builder()
            .setResolutionSelector(resSelector)
            .setTargetRotation(rotation)
            .build()
            .also { it.surfaceProvider = pv.surfaceProvider }

        p.unbindAll()
        torchOn = false

        try {
            if (mode == "video") {
                val order = when (videoQuality) {
                    "720p" -> listOf(Quality.HD, Quality.SD, Quality.FHD, Quality.LOWEST)
                    "4k" -> listOf(Quality.UHD, Quality.FHD, Quality.HD, Quality.SD, Quality.LOWEST)
                    else -> listOf(Quality.FHD, Quality.HD, Quality.SD, Quality.LOWEST)
                }
                val recorder = Recorder.Builder()
                    .setQualitySelector(QualitySelector.fromOrderedList(order, FallbackStrategy.higherQualityOrLowerThan(Quality.LOWEST)))
                    .build()
                val vc = VideoCapture.Builder(recorder)
                    .setVideoStabilizationEnabled(stabilize)
                    .setTargetRotation(rotation)
                    .build()
                val ic = buildImageCapture(resSelector, extCode, null)
                camera = try {
                    canSnapshot = true
                    p.bindToLifecycle(lc, selector, preview, vc, ic)
                } catch (e: Exception) {
                    Log.i(TAG, "3-stream video+snapshot not supported here; binding video only")
                    canSnapshot = false
                    p.unbindAll()
                    p.bindToLifecycle(lc, selector, preview, vc)
                }
                videoCapture = vc
                imageCapture = if (canSnapshot) ic else null
            } else {
                // Probe capabilities (ZSL + Ultra HDR) before finalizing ImageCapture.
                val probe = p.bindToLifecycle(lc, selector, preview)
                val info = probe.cameraInfo
                val ic = buildImageCapture(resSelector, extCode, info)
                p.unbindAll()
                camera = p.bindToLifecycle(lc, selector, preview, ic)
                imageCapture = ic
                videoCapture = null
                canSnapshot = false
            }
            observeCamera(camera!!.cameraInfo)
            if (mode == "video" && flash == "on" && camera!!.cameraInfo.hasFlashUnit()) {
                camera!!.cameraControl.enableTorch(true)
                torchOn = true
            }
            sendState()
        } catch (e: Exception) {
            Log.w(TAG, "bind failed for mode=$mode", e)
            if (mode != "photo") {
                mode = "photo"
                bind()
            } else {
                send(BridgeEvent.CAMERA_ERROR.message().put(BridgeField.CODE, "bind").put(BridgeField.MESSAGE, e.message ?: "Could not start the camera."))
            }
        }
    }

    private fun buildImageCapture(resSelector: ResolutionSelector, extCode: Int, info: CameraInfo?): ImageCapture {
        val b = ImageCapture.Builder()
            .setResolutionSelector(resSelector)
            .setTargetRotation(rotation)
            .setFlashMode(flashCodeOf(flash))
        val capMode = when {
            photoQuality == "quality" -> ImageCapture.CAPTURE_MODE_MAXIMIZE_QUALITY
            extCode == ExtensionMode.NONE && info?.isZslSupported == true -> ImageCapture.CAPTURE_MODE_ZERO_SHUTTER_LAG
            else -> ImageCapture.CAPTURE_MODE_MINIMIZE_LATENCY
        }
        b.setCaptureMode(capMode)
        val caps = info?.let { runCatching { ImageCapture.getImageCaptureCapabilities(it) }.getOrNull() }
        ultraHdrSupported = caps?.supportedOutputFormats?.contains(ImageCapture.OUTPUT_FORMAT_JPEG_ULTRA_HDR) == true
        if (ultraHdr && ultraHdrSupported) {
            b.setOutputFormat(ImageCapture.OUTPUT_FORMAT_JPEG_ULTRA_HDR)
        }
        return b.build()
    }

    private fun flashCodeOf(f: String) = when (f) {
        "on" -> ImageCapture.FLASH_MODE_ON
        "off" -> ImageCapture.FLASH_MODE_OFF
        else -> ImageCapture.FLASH_MODE_AUTO
    }

    private fun observeCamera(info: CameraInfo) {
        hasFlash = info.hasFlashUnit()
        val zs = info.zoomState.value
        zoomRatio = zs?.zoomRatio ?: 1f
        zoomMin = zs?.minZoomRatio ?: 1f
        zoomMax = zs?.maxZoomRatio ?: 1f
        val es = info.exposureState
        expIndex = es.exposureCompensationIndex
        expMin = es.exposureCompensationRange.lower
        expMax = es.exposureCompensationRange.upper
        expStep = es.exposureCompensationStep.toFloat()
        val lc = lifecycle ?: return
        info.zoomState.observe(lc) { z ->
            if (z == null) return@observe
            zoomRatio = z.zoomRatio
            zoomMin = z.minZoomRatio
            zoomMax = z.maxZoomRatio
        }
    }

    // ---------------------------------------------------------------- controls

    fun setMode(next: String) {
        if (!isOpen || recordingState != "idle" || next == mode) return
        if (next !in availableModes) return
        mode = next
        bind()
    }

    fun flip() {
        if (!isOpen || recordingState != "idle" || !canFlip) return
        facing = if (facing == CameraSelector.LENS_FACING_BACK) CameraSelector.LENS_FACING_FRONT else CameraSelector.LENS_FACING_BACK
        bind()
    }

    fun setFlash(next: String) {
        if (next !in listOf("auto", "on", "off")) return
        flash = next
        savePrefs()
        imageCapture?.flashMode = flashCodeOf(next)
        if (mode == "video" && hasFlash) {
            val want = next == "on"
            camera?.cameraControl?.enableTorch(want)
            torchOn = want
        }
        sendState()
    }

    fun setTorch(on: Boolean) {
        if (!hasFlash) return
        camera?.cameraControl?.enableTorch(on)
        torchOn = on
        sendState()
    }

    fun setZoom(ratio: Float) {
        val clamped = ratio.coerceIn(zoomMin, zoomMax)
        zoomRatio = clamped
        camera?.cameraControl?.setZoomRatio(clamped)
    }

    fun setExposure(index: Int) {
        if (expMin == expMax) return
        val clamped = index.coerceIn(expMin, expMax)
        expIndex = clamped
        camera?.cameraControl?.setExposureCompensationIndex(clamped)
    }

    fun focus(nx: Float, ny: Float, lock: Boolean) {
        val ctrl: CameraControl = camera?.cameraControl ?: return
        val pv = previewView ?: return
        if (nx < 0f || ny < 0f) {
            ctrl.cancelFocusAndMetering()
            return
        }
        val pt = pv.meteringPointFactory.createPoint(nx.coerceIn(0f, 1f) * pv.width, ny.coerceIn(0f, 1f) * pv.height)
        val b = FocusMeteringAction.Builder(pt, FocusMeteringAction.FLAG_AF or FocusMeteringAction.FLAG_AE or FocusMeteringAction.FLAG_AWB)
        if (lock) b.disableAutoCancel() else b.setAutoCancelDuration(4, TimeUnit.SECONDS)
        ctrl.startFocusAndMetering(b.build())
    }

    fun updateSettings(m: JSONObject) {
        var rebind = false
        if (m.has("aspect")) {
            val v = m.optString("aspect")
            if (v in listOf("4:3", "16:9") && v != aspect) { aspect = v; rebind = true }
        }
        if (m.has("photoQuality")) {
            val v = m.optString("photoQuality")
            if (v in listOf("fast", "quality") && v != photoQuality) { photoQuality = v; rebind = true }
        }
        if (m.has("videoQuality")) {
            val v = m.optString("videoQuality")
            if (v in listOf("720p", "1080p", "4k") && v != videoQuality) { videoQuality = v; rebind = mode == "video" }
        }
        if (m.has("stabilize")) {
            val v = m.optBoolean("stabilize", true)
            if (v != stabilize) { stabilize = v; rebind = mode == "video" }
        }
        if (m.has("mirrorFront")) mirrorFront = m.optBoolean("mirrorFront", false)
        if (m.has("saveGallery")) saveGallery = m.optBoolean("saveGallery", true)
        if (m.has("ultraHdr")) {
            val v = m.optBoolean("ultraHdr", true)
            if (v != ultraHdr) { ultraHdr = v; rebind = mode != "video" }
        }
        savePrefs()
        if (rebind && isOpen && recordingState == "idle") bind() else sendState()
    }

    // ---------------------------------------------------------------- capture

    private fun nextName(prefix: String, ext: String): String {
        val now = System.currentTimeMillis()
        val sec = now / 1000
        if (sec == lastShotSec) shotSeq++ else { lastShotSec = sec; shotSeq = 0 }
        return CameraLogic.captureFileName(prefix, now, shotSeq, ext)
    }

    fun shoot(opts: JSONObject?) {
        val ic = imageCapture ?: return
        if (shooting) return
        shooting = true
        val save = opts?.let { if (it.has("saveGallery")) it.optBoolean("saveGallery") else saveGallery } ?: saveGallery
        val name = nextName("IMG", "jpg")
        val meta = ImageCapture.Metadata().apply {
            isReversedHorizontal = facing == CameraSelector.LENS_FACING_FRONT && mirrorFront
        }
        val cacheFile = if (save) null else File(Captures.dir(activity), name)
        val outOpts = if (save) {
            val cv = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, name)
                put(MediaStore.MediaColumns.MIME_TYPE, "image/jpeg")
                put(MediaStore.MediaColumns.RELATIVE_PATH, "${Environment.DIRECTORY_DCIM}/Camera")
            }
            ImageCapture.OutputFileOptions.Builder(activity.contentResolver, MediaStore.Images.Media.EXTERNAL_CONTENT_URI, cv)
                .setMetadata(meta)
                .build()
        } else {
            ImageCapture.OutputFileOptions.Builder(cacheFile!!).setMetadata(meta).build()
        }
        ic.takePicture(outOpts, io, object : ImageCapture.OnImageSavedCallback {
            override fun onImageSaved(res: ImageCapture.OutputFileResults) {
                val item = runCatching {
                    if (save) {
                        val uri = res.savedUri ?: throw IllegalStateException("No saved URI")
                        mediaItemForUri(uri, "image", name, "image/jpeg", 0L, savedToGallery = true)
                    } else {
                        val f = cacheFile!!
                        val cid = Device.registerCapturedFile(f, "image/jpeg")
                        JSONObject()
                            .put("id", cid)
                            .put("captureId", cid)
                            .put("kind", "image")
                            .put("name", f.name)
                            .put("mime", "image/jpeg")
                            .put("size", f.length())
                            .put("w", 0)
                            .put("h", 0)
                            .put("ms", 0)
                            .put("at", System.currentTimeMillis())
                            .put("savedToGallery", false)
                    }
                }.getOrElse { e ->
                    Log.w(TAG, "reading saved photo failed", e)
                    activity.runOnUiThread {
                        shooting = false
                        send(BridgeEvent.CAMERA_ERROR.message().put(BridgeField.CODE, "save").put(BridgeField.MESSAGE, e.message ?: "Could not save photo."))
                    }
                    return
                }
                activity.runOnUiThread {
                    shooting = false
                    send(BridgeEvent.CAMERA_SHOT.message().put(BridgeField.ITEM, item))
                }
            }

            override fun onError(e: ImageCaptureException) {
                Log.w(TAG, "takePicture failed", e)
                activity.runOnUiThread {
                    shooting = false
                    send(BridgeEvent.CAMERA_ERROR.message().put(BridgeField.CODE, "capture").put(BridgeField.MESSAGE, e.message ?: "Could not take photo."))
                }
            }
        })
    }

    @SuppressLint("MissingPermission")
    fun startRecording(opts: JSONObject?) {
        if (!isOpen || recordingState != "idle") return
        val vc = videoCapture ?: return
        val save = opts?.let { if (it.has("saveGallery")) it.optBoolean("saveGallery") else saveGallery } ?: saveGallery
        val wantAudio = opts?.optBoolean("audio", true) ?: true
        if (wantAudio && activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            activity.askForMic { granted ->
                if (isOpen && recordingState == "idle") beginRecording(vc, save, granted)
            }
            return
        }
        beginRecording(vc, save, wantAudio)
    }

    @SuppressLint("MissingPermission")
    private fun beginRecording(vc: VideoCapture<Recorder>, save: Boolean, withAudio: Boolean) {
        val name = nextName("VID", "mp4")
        pendingRecSavedGallery = save
        val pending = if (save) {
            pendingRecFile = null
            val cv = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, name)
                put(MediaStore.MediaColumns.MIME_TYPE, "video/mp4")
                put(MediaStore.MediaColumns.RELATIVE_PATH, "${Environment.DIRECTORY_DCIM}/Camera")
            }
            val mo = MediaStoreOutputOptions.Builder(activity.contentResolver, MediaStore.Video.Media.EXTERNAL_CONTENT_URI)
                .setContentValues(cv)
                .build()
            vc.output.prepareRecording(activity, mo)
        } else {
            val f = File(Captures.dir(activity), name)
            pendingRecFile = f
            vc.output.prepareRecording(activity, FileOutputOptions.Builder(f).build())
        }
        val prepared = if (withAudio) pending.withAudioEnabled() else pending
        recStartMs = System.currentTimeMillis()
        lastRecSendMs = 0L
        recordingState = "recording"
        sendState()
        val main = ContextCompat.getMainExecutor(activity)
        recording = prepared.start(main) { ev ->
            when (ev) {
                is VideoRecordEvent.Start -> {
                    recordingState = "recording"
                    send(BridgeEvent.CAMERA_REC.message().put(BridgeField.STATE, "recording").put(BridgeField.MS, 0).put(BridgeField.BYTES, 0))
                }
                is VideoRecordEvent.Pause -> {
                    recordingState = "paused"
                    val st = ev.recordingStats
                    send(BridgeEvent.CAMERA_REC.message().put(BridgeField.STATE, "paused").put(BridgeField.MS, st.recordedDurationNanos / 1_000_000).put(BridgeField.BYTES, st.numBytesRecorded))
                }
                is VideoRecordEvent.Resume -> {
                    recordingState = "recording"
                    val st = ev.recordingStats
                    send(BridgeEvent.CAMERA_REC.message().put(BridgeField.STATE, "recording").put(BridgeField.MS, st.recordedDurationNanos / 1_000_000).put(BridgeField.BYTES, st.numBytesRecorded))
                }
                is VideoRecordEvent.Status -> {
                    val now = System.currentTimeMillis()
                    if (now - lastRecSendMs >= 250) {
                        lastRecSendMs = now
                        val st = ev.recordingStats
                        send(BridgeEvent.CAMERA_REC.message().put(BridgeField.STATE, recordingState).put(BridgeField.MS, st.recordedDurationNanos / 1_000_000).put(BridgeField.BYTES, st.numBytesRecorded))
                    }
                }
                is VideoRecordEvent.Finalize -> {
                    val durMs = ev.recordingStats.recordedDurationNanos / 1_000_000
                    val f = pendingRecFile
                    val wasSaved = pendingRecSavedGallery
                    pendingRecFile = null
                    recording = null
                    recordingState = "idle"
                    send(BridgeEvent.CAMERA_REC.message().put(BridgeField.STATE, "idle").put(BridgeField.MS, 0).put(BridgeField.BYTES, 0))
                    val err = ev.error
                    if (err != VideoRecordEvent.Finalize.ERROR_NONE && err != VideoRecordEvent.Finalize.ERROR_SOURCE_INACTIVE) {
                        Log.w(TAG, "video finalize error=$err", ev.cause)
                        if (err != VideoRecordEvent.Finalize.ERROR_NO_VALID_DATA) {
                            send(BridgeEvent.CAMERA_ERROR.message().put(BridgeField.CODE, "video").put(BridgeField.MESSAGE, "Could not finish recording (code $err)."))
                        }
                        return@start
                    }
                    io.execute {
                        val item = runCatching {
                            if (wasSaved) {
                                val uri = ev.outputResults.outputUri
                                mediaItemForUri(uri, "video", name, "video/mp4", durMs, savedToGallery = true)
                            } else {
                                val file = f ?: throw IllegalStateException("No recorded file")
                                val cid = Device.registerCapturedFile(file, "video/mp4")
                                JSONObject()
                                    .put("id", cid)
                                    .put("captureId", cid)
                                    .put("kind", "video")
                                    .put("name", file.name)
                                    .put("mime", "video/mp4")
                                    .put("size", file.length())
                                    .put("w", 0)
                                    .put("h", 0)
                                    .put("ms", durMs)
                                    .put("at", System.currentTimeMillis())
                                    .put("savedToGallery", false)
                            }
                        }.getOrNull()
                        activity.runOnUiThread {
                            if (item != null) send(BridgeEvent.CAMERA_SHOT.message().put(BridgeField.ITEM, item))
                            sendState()
                        }
                    }
                }
            }
        }
    }

    fun pauseRecording() {
        if (recordingState == "recording") recording?.pause()
    }

    fun resumeRecording() {
        if (recordingState == "paused") recording?.resume()
    }

    fun stopRecording() = stopRecordingInternal(discard = false)

    private fun stopRecordingInternal(discard: Boolean) {
        val r = recording ?: return
        if (discard) pendingRecFile?.let { it.deleteOnExit() }
        recording = null
        recordingState = "idle"
        runCatching { r.stop() }
    }

    // ---------------------------------------------------------------- system camera handoff (#3 hybrid)

    /**
     * Launches the phone's full default camera app (e.g. GrapheneOS Camera) and auto-attaches new shots on return.
     * When the app holds gallery read access, launches the unrestricted STILL_IMAGE_CAMERA intent and detects all
     * newly saved MediaStore items on resume. Without gallery access, falls back to ACTION_IMAGE_CAPTURE writing to
     * a MediaStore entry we own in DCIM/Camera so it still saves to the gallery and returns cleanly.
     */
    fun openSystemCamera() {
        close()
        val hasGallery = Device.mediaAccess(activity) == "all"
        if (hasGallery) {
            io.execute {
                val maxId = latestMediaId()
                val sinceSec = System.currentTimeMillis() / 1000
                activity.runOnUiThread {
                    val i = Intent(MediaStore.INTENT_ACTION_STILL_IMAGE_CAMERA)
                    try {
                        systemCamLastMediaId = maxId
                        systemCamSinceSec = sinceSec
                        activity.startActivity(i)
                    } catch (e: ActivityNotFoundException) {
                        systemCamSinceSec = null
                        launchManagedSystemCapture()
                    }
                }
            }
        } else {
            launchManagedSystemCapture()
        }
    }

    private fun launchManagedSystemCapture() {
        val name = nextName("IMG", "jpg")
        val cv = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, name)
            put(MediaStore.MediaColumns.MIME_TYPE, "image/jpeg")
            put(MediaStore.MediaColumns.RELATIVE_PATH, "${Environment.DIRECTORY_DCIM}/Camera")
        }
        val uri = runCatching { activity.contentResolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, cv) }.getOrNull()
        if (uri == null) {
            send(BridgeEvent.CAMERA_ERROR.message().put(BridgeField.CODE, "system").put(BridgeField.MESSAGE, "Could not create a photo entry."))
            return
        }
        systemCamCaptureUri = uri
        val intent = Intent(MediaStore.ACTION_IMAGE_CAPTURE)
            .putExtra(MediaStore.EXTRA_OUTPUT, uri)
            .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        activity.launchSystemCameraForResult(intent) { ok ->
            val u = systemCamCaptureUri
            systemCamCaptureUri = null
            if (u == null) return@launchSystemCameraForResult
            io.execute {
                val size = if (ok) runCatching { activity.contentResolver.openAssetFileDescriptor(u, "r")?.use { it.length } ?: 0L }.getOrDefault(0L) else 0L
                if (!ok || size <= 0L) {
                    runCatching { activity.contentResolver.delete(u, null, null) }
                    return@execute
                }
                val item = runCatching { mediaItemForUri(u, "image", name, "image/jpeg", 0L, savedToGallery = true) }.getOrNull()
                if (item != null) {
                    activity.runOnUiThread {
                        send(BridgeEvent.CAMERA_SYSTEM_RESULT.message().put(BridgeField.ITEMS, JSONArray().put(item)))
                    }
                }
            }
        }
    }

    private fun checkSystemCameraReturn() {
        val since = systemCamSinceSec ?: return
        val afterId = systemCamLastMediaId
        systemCamSinceSec = null
        io.execute {
            val found = queryMediaSince(afterId, since - 2)
            if (found.length() > 0) {
                activity.runOnUiThread {
                    send(BridgeEvent.CAMERA_SYSTEM_RESULT.message().put(BridgeField.ITEMS, found))
                }
            }
        }
    }

    private fun latestMediaId(): Long {
        val uri = MediaStore.Files.getContentUri("external")
        val T = MediaStore.Files.FileColumns.MEDIA_TYPE
        val sel = "($T = ${MediaStore.Files.FileColumns.MEDIA_TYPE_IMAGE} OR $T = ${MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO})"
        return runCatching {
            activity.contentResolver.query(
                uri, arrayOf(MediaStore.MediaColumns._ID),
                android.os.Bundle().apply {
                    putString(android.content.ContentResolver.QUERY_ARG_SQL_SELECTION, sel)
                    putString(android.content.ContentResolver.QUERY_ARG_SQL_SORT_ORDER, "${MediaStore.MediaColumns._ID} DESC")
                    putInt(android.content.ContentResolver.QUERY_ARG_LIMIT, 1)
                }, null,
            )?.use { c -> if (c.moveToFirst()) c.getLong(0) else 0L } ?: 0L
        }.getOrDefault(0L)
    }

    private fun queryMediaSince(afterId: Long, sinceSec: Long): JSONArray {
        val uri = MediaStore.Files.getContentUri("external")
        val T = MediaStore.Files.FileColumns.MEDIA_TYPE
        val sel = "($T = ${MediaStore.Files.FileColumns.MEDIA_TYPE_IMAGE} OR $T = ${MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO}) AND ${MediaStore.MediaColumns._ID} > ? AND ${MediaStore.MediaColumns.DATE_ADDED} >= ? AND ${MediaStore.MediaColumns.SIZE} > 0"
        val cols = arrayOf(
            MediaStore.MediaColumns._ID, T, MediaStore.MediaColumns.DISPLAY_NAME, MediaStore.MediaColumns.MIME_TYPE,
            MediaStore.MediaColumns.SIZE, MediaStore.MediaColumns.WIDTH, MediaStore.MediaColumns.HEIGHT,
            MediaStore.MediaColumns.DURATION, MediaStore.MediaColumns.DATE_MODIFIED,
        )
        val arr = JSONArray()
        runCatching {
            activity.contentResolver.query(
                uri, cols,
                android.os.Bundle().apply {
                    putString(android.content.ContentResolver.QUERY_ARG_SQL_SELECTION, sel)
                    putStringArray(android.content.ContentResolver.QUERY_ARG_SQL_SELECTION_ARGS, arrayOf(afterId.toString(), sinceSec.toString()))
                    putString(android.content.ContentResolver.QUERY_ARG_SQL_SORT_ORDER, "${MediaStore.MediaColumns._ID} ASC")
                    putInt(android.content.ContentResolver.QUERY_ARG_LIMIT, 10)
                }, null,
            )?.use { cur ->
                while (cur.moveToNext()) {
                    val id = cur.getLong(0)
                    val isVid = cur.getInt(1) == MediaStore.Files.FileColumns.MEDIA_TYPE_VIDEO
                    val mediaUri = ContentUris.withAppendedId(if (isVid) MediaStore.Video.Media.EXTERNAL_CONTENT_URI else MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id)
                    val cid = Device.registerCapturedUri(mediaUri, cur.getString(3) ?: if (isVid) "video/mp4" else "image/jpeg")
                    arr.put(
                        JSONObject()
                            .put("id", "${if (isVid) "v" else "i"}$id")
                            .put("captureId", cid)
                            .put("kind", if (isVid) "video" else "image")
                            .put("name", cur.getString(2) ?: if (isVid) "video.mp4" else "photo.jpg")
                            .put("mime", cur.getString(3) ?: if (isVid) "video/mp4" else "image/jpeg")
                            .put("size", cur.getLong(4))
                            .put("w", cur.getInt(5))
                            .put("h", cur.getInt(6))
                            .put("ms", cur.getLong(7))
                            .put("at", cur.getLong(8) * 1000)
                            .put("savedToGallery", true),
                    )
                }
            }
        }
        return arr
    }

    // ---------------------------------------------------------------- metadata + state

    private fun mediaItemForUri(uri: Uri, kind: String, fallbackName: String, fallbackMime: String, fallbackMs: Long, savedToGallery: Boolean): JSONObject {
        var name = fallbackName
        var mime = fallbackMime
        var size = 0L
        var w = 0
        var h = 0
        var ms = fallbackMs
        runCatching {
            activity.contentResolver.query(
                uri,
                arrayOf(MediaStore.MediaColumns.DISPLAY_NAME, MediaStore.MediaColumns.MIME_TYPE, MediaStore.MediaColumns.SIZE, MediaStore.MediaColumns.WIDTH, MediaStore.MediaColumns.HEIGHT, MediaStore.MediaColumns.DURATION),
                null, null, null,
            )?.use { c ->
                if (c.moveToFirst()) {
                    c.getString(0)?.takeIf { it.isNotBlank() }?.let { name = it }
                    c.getString(1)?.takeIf { it.isNotBlank() }?.let { mime = it }
                    size = c.getLong(2)
                    w = c.getInt(3)
                    h = c.getInt(4)
                    val d = c.getLong(5)
                    if (d > 0) ms = d
                }
            }
        }
        if (size <= 0L) {
            size = runCatching { activity.contentResolver.openAssetFileDescriptor(uri, "r")?.use { it.length } ?: 0L }.getOrDefault(0L)
        }
        val cid = Device.registerCapturedUri(uri, mime)
        val msId = runCatching { ContentUris.parseId(uri) }.getOrNull()
        val id = if (msId != null) "${if (kind == "video") "v" else "i"}$msId" else cid
        return JSONObject()
            .put("id", id)
            .put("captureId", cid)
            .put("kind", kind)
            .put("name", name)
            .put("mime", mime)
            .put("size", size)
            .put("w", w)
            .put("h", h)
            .put("ms", ms)
            .put("at", System.currentTimeMillis())
            .put("savedToGallery", savedToGallery)
    }

    private fun sendState() {
        val presets = JSONArray()
        for (p in CameraLogic.zoomPresets(zoomMin, zoomMax)) presets.put(p.toDouble())
        val modes = JSONArray()
        for (m in availableModes) modes.put(m)
        send(
            BridgeEvent.CAMERA_STATE.message()
                .put("open", isOpen)
                .put("ready", camera != null)
                .put("facing", if (facing == CameraSelector.LENS_FACING_FRONT) "front" else "back")
                .put("canFlip", canFlip)
                .put("mode", mode)
                .put("modes", modes)
                .put("hasFlash", hasFlash)
                .put("flash", flash)
                .put("torch", torchOn)
                .put("canSnapshot", canSnapshot)
                .put("recording", recordingState)
                .put("ultraHdrSupported", ultraHdrSupported)
                .put("zoom", JSONObject().put("ratio", zoomRatio.toDouble()).put("min", zoomMin.toDouble()).put("max", zoomMax.toDouble()).put("presets", presets))
                .put("exposure", JSONObject().put("index", expIndex).put("min", expMin).put("max", expMax).put("step", expStep.toDouble()))
                .put(
                    "settings",
                    JSONObject()
                        .put("aspect", aspect)
                        .put("photoQuality", photoQuality)
                        .put("videoQuality", videoQuality)
                        .put("stabilize", stabilize)
                        .put("mirrorFront", mirrorFront)
                        .put("saveGallery", saveGallery)
                        .put("ultraHdr", ultraHdr),
                ),
        )
    }

    private fun send(o: JSONObject) {
        activity.bridge?.send(o)
    }
}
