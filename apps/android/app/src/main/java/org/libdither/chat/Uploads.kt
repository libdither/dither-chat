package org.libdither.chat

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * History uploads that go on with the app closed (docs/import.md). The page asks for a pick; the app lists what was
 * picked (files, or every file under a folder, which a WebView's picker can't do), finds or makes the hub's upload for
 * it, and [UploadService] sends it in pieces at their offsets, as the page does, from a dataSync foreground service.
 *
 * The job is kept in a file, so a pause, a lost connection or Android stopping the app carries on from what the hub
 * has, never from the start. The picked files are read through persisted read permissions on their content URIs.
 */
object Uploads {
    private const val TAG = "DitherUpload"
    /** The hub's IMPORT_CHUNK (packages/protocol/src/imports.ts): it refuses larger pieces. */
    const val PIECE = 8 * 1024 * 1024

    class Part(val uri: Uri, val path: String, val size: Long)

    internal data class PartRecord(val uri: String, val path: String, val size: Long)

    internal data class JobRecord(
        val source: String?,
        val account: String,
        val name: String,
        val parts: List<PartRecord>,
        val state: String,
        val error: String?,
        val received: Long,
        val picked: List<String> = emptyList(),
        val tree: String? = null,
    ) {
        val size: Long get() = parts.sumOf { it.size }
    }

    internal sealed class PieceResponse {
        object Ok : PieceResponse()
        data class Conflict(val received: Long?) : PieceResponse()
        object Gone : PieceResponse()
        data class ClientError(val message: String) : PieceResponse()
        data class Retryable(val message: String) : PieceResponse()
    }

    class Job(
        /** The hub's upload; null until the picked files are listed (state `listing`). */
        val source: String?,
        val account: String,
        val name: String,
        val parts: List<Part>,
        /** listing, running, paused, error */
        var state: String,
        var error: String?,
        var received: Long,
        /** What was picked (documents, or one folder), kept so [clear] revokes only this job's persisted permissions. */
        val picked: List<Uri> = emptyList(),
        val tree: Uri? = null,
    ) {
        val size: Long get() = parts.sumOf { it.size }
        internal fun toRecord() = JobRecord(
            source, account, name,
            parts.map { PartRecord(it.uri.toString(), it.path, it.size) },
            state, error, received, picked.map { it.toString() }, tree?.toString(),
        )
    }

    private fun file(c: Context) = File(c.filesDir, "upload.json")

    internal fun parseJobRecord(text: String): JobRecord? = runCatching {
        val o = JSONObject(text)
        val a = o.getJSONArray("parts")
        val parts = (0 until a.length()).map { a.getJSONObject(it).let { p -> PartRecord(p.getString("uri"), p.getString("path"), p.getLong("size")) } }
        val picked = o.optJSONArray("picked")?.let { p -> (0 until p.length()).map { p.getString(it) } } ?: emptyList()
        JobRecord(o.optString("source").ifEmpty { null }, o.getString("account"), o.getString("name"), parts, o.getString("state"), o.optString("error").ifEmpty { null }, o.optLong("received"), picked, o.optString("tree").ifEmpty { null })
    }.getOrNull()

    internal fun formatJobRecord(j: JobRecord): JSONObject {
        val parts = JSONArray()
        for (p in j.parts) parts.put(JSONObject().put("uri", p.uri).put("path", p.path).put("size", p.size))
        return JSONObject().put("source", j.source ?: "").put("account", j.account).put("name", j.name).put("parts", parts)
            .put("state", j.state).put("error", j.error ?: "").put("received", j.received)
            .put("picked", JSONArray(j.picked)).put("tree", j.tree ?: "")
    }

    internal fun loadRecord(dir: File): JobRecord? = runCatching { parseJobRecord(File(dir, "upload.json").readText()) }.getOrNull()

    internal fun saveRecord(dir: File, j: JobRecord) {
        val tmp = File(dir, "upload.json.tmp")
        tmp.writeText(formatJobRecord(j).toString())
        tmp.renameTo(File(dir, "upload.json"))
    }

    @Synchronized
    fun load(c: Context): Job? = loadRecord(c.filesDir)?.let { r ->
        Job(r.source, r.account, r.name, r.parts.map { Part(Uri.parse(it.uri), it.path, it.size) }, r.state, r.error, r.received, r.picked.map(Uri::parse), r.tree?.let(Uri::parse))
    }

    @Synchronized
    fun save(c: Context, j: Job) = saveRecord(c.filesDir, j.toRecord())

    /** Forget the job and give back only the read permissions belonging to it. What the hub has stays there. */
    @Synchronized
    fun clear(c: Context, job: Job? = null) {
        val target = job ?: load(c)
        file(c).delete()
        if (target == null) return
        val owned = HashSet<Uri>().apply {
            target.tree?.let(::add)
            addAll(target.picked)
            target.parts.forEach { add(it.uri) }
        }
        if (owned.isEmpty()) return
        for (p in c.contentResolver.persistedUriPermissions) {
            if (p.uri in owned) {
                runCatching { c.contentResolver.releasePersistableUriPermission(p.uri, Intent.FLAG_GRANT_READ_URI_PERMISSION) }
            }
        }
    }

    internal fun stateJson(j: JobRecord?, liveReceived: Long? = null, state: String? = null): JSONObject {
        val o = BridgeEvent.UPLOAD.message()
        if (j == null) return o.put("state", state ?: "none")
        return o.put("state", state ?: j.state).put("source", j.source ?: JSONObject.NULL).put("accountId", j.account).put("name", j.name.ifEmpty { JSONObject.NULL })
            .put("received", liveReceived ?: j.received).put("size", j.size).put("files", j.parts.size)
            .put("error", j.error ?: JSONObject.NULL)
    }

    /** What the page shows: the job, or none. `received` is live while the service runs. */
    fun state(c: Context, j: Job? = load(c), state: String? = null): JSONObject =
        stateJson(j?.toRecord(), UploadService.live?.liveReceived(), state)

    /** Parses the `received` byte offset from an HTTP 409 JSON body, or null if absent or non-JSON. */
    internal fun parseConflictReceived(text: String): Long? = runCatching {
        val o = JSONObject(text)
        if (o.has("received")) o.getLong("received").takeIf { it >= 0 } else null
    }.getOrNull()

    internal fun nextPieceLength(size: Long, offset: Long, maxPiece: Int = PIECE): Int =
        minOf(maxPiece.toLong(), (size - offset).coerceAtLeast(0L)).toInt()

    internal fun retryBackoffMs(failures: Int): Long =
        minOf(60_000L, 1000L shl minOf(failures.coerceAtLeast(0), 6))

    internal fun progressPermille(received: Long, size: Long): Int =
        if (size > 0) (received * 1000 / size).toInt().coerceIn(0, 1000) else 0

    internal fun formatBytes(bytes: Long, locale: Locale = Locale.getDefault()): String {
        val units = arrayOf("B", "KB", "MB", "GB", "TB")
        var v = bytes.toDouble()
        var i = 0
        while (v >= 1024 && i < units.size - 1) {
            v /= 1024
            i++
        }
        return if (i == 0) "$bytes B" else String.format(locale, if (v < 10) "%.1f %s" else "%.0f %s", v, units[i])
    }

    internal fun classifyPieceResponse(code: Int, text: String): PieceResponse = when {
        code in 200..299 -> PieceResponse.Ok
        code == 409 -> PieceResponse.Conflict(parseConflictReceived(text))
        code == 404 -> PieceResponse.Gone
        code in 400..499 -> PieceResponse.ClientError(Hub.errorOf(text).ifEmpty { "The hub refused a piece ($code)." })
        else -> PieceResponse.Retryable(Hub.errorOf(text).ifEmpty { "HTTP $code" })
    }

    // ---------------------------------------------------------------- after the pick

    /**
     * Right after the pick, while the app is in front (Android lets a foreground service start only then): keep read
     * access to what was picked, and start the service, which lists it and uploads it.
     */
    fun begin(c: Context, account: String, uris: List<Uri>, tree: Uri?) {
        (if (tree != null) listOf(tree) else uris).forEach { take(c, it) }
        save(c, Job(null, account, "", emptyList(), "listing", null, 0, if (tree != null) emptyList() else uris, tree))
        UploadService.start(c)
    }

    /**
     * List the picked files, then find the hub's unfinished upload of the same files or make a new one. On the
     * service's thread. Returns the job as it will be sent.
     */
    fun prepare(c: Context, j: Job): Job {
        val (name, parts) = if (j.tree != null) listTree(c, j.tree) else listFiles(c, j.picked)
        if (parts.isEmpty()) throw IOException("There are no files in $name.")
        if (parts.sumOf { it.size } <= 0) throw IOException("Those files are empty.")
        Push.toPage(BridgeEvent.UPLOAD.message().put(BridgeField.STATE, "listing").put(BridgeField.ACCOUNT_ID, j.account).put(BridgeField.NAME, name).put(BridgeField.FILES, parts.size))
        val source = findPartial(c, j.account, parts) ?: create(c, j.account, parts)
        return Job(source, j.account, name, parts, "running", null, 0, j.picked, j.tree)
    }

    private fun take(c: Context, u: Uri) {
        if (c.contentResolver.persistedUriPermissions.any { it.uri == u && it.isReadPermission }) return
        runCatching { c.contentResolver.takePersistableUriPermission(u, Intent.FLAG_GRANT_READ_URI_PERMISSION) }
            .onFailure { Log.w(TAG, "no lasting permission for a picked file; it uploads while the app lives", it) }
    }

    private fun listFiles(c: Context, uris: List<Uri>): Pair<String, List<Part>> {
        val parts = ArrayList<Part>()
        val seen = HashSet<String>()
        for (u in uris) {
            var name: String? = null
            var size = -1L
            c.contentResolver.query(u, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { q ->
                if (q.moveToFirst()) {
                    name = q.getString(0)
                    if (!q.isNull(1)) size = q.getLong(1)
                }
            }
            if (size < 0) size = c.contentResolver.openFileDescriptor(u, "r")?.use { it.statSize } ?: -1
            if (size < 0) throw IOException("Android doesn't say how large ${name ?: "a picked file"} is.")
            val path = uniquePath(name ?: "file", seen)
            parts.add(Part(u, path, size))
        }
        return (if (parts.size == 1) parts[0].path else "${parts.size} files") to parts
    }

    /** Every file under a picked folder, with paths that start at the folder, as a browser's folder pick gives them. */
    private fun listTree(c: Context, tree: Uri): Pair<String, List<Part>> {
        val rootId = DocumentsContract.getTreeDocumentId(tree)
        var rootName = "folder"
        c.contentResolver.query(DocumentsContract.buildDocumentUriUsingTree(tree, rootId), arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null)?.use { q ->
            if (q.moveToFirst()) rootName = q.getString(0) ?: rootName
        }
        rootName = clean(rootName)
        val parts = ArrayList<Part>()
        val dirs = ArrayDeque(listOf(rootId to rootName))
        val cols = arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_SIZE)
        while (dirs.isNotEmpty()) {
            val (id, at) = dirs.removeFirst()
            c.contentResolver.query(DocumentsContract.buildChildDocumentsUriUsingTree(tree, id), cols, null, null, null)?.use { q ->
                while (q.moveToNext()) {
                    val childId = q.getString(0)
                    val name = clean(q.getString(1) ?: "")
                    if (name.isEmpty()) {
                        // nameless: skipped
                    } else if (q.getString(2) == DocumentsContract.Document.MIME_TYPE_DIR) dirs.add(childId to "$at/$name")
                    else {
                        val docUri = DocumentsContract.buildDocumentUriUsingTree(tree, childId)
                        val sizeIdx = q.getColumnIndex(DocumentsContract.Document.COLUMN_SIZE)
                        var size = if (sizeIdx < 0 || q.isNull(sizeIdx)) -1L else q.getLong(sizeIdx)
                        if (size < 0) size = runCatching { c.contentResolver.openFileDescriptor(docUri, "r")?.use { it.statSize } }.getOrNull() ?: -1L
                        if (size < 0) throw IOException("Android doesn't say how large $at/$name is.")
                        parts.add(Part(docUri, "$at/$name", size))
                    }
                }
            }
        }
        parts.sortBy { it.path }
        return rootName to parts
    }

    /** One path segment's worth of name: no slashes, no dot-only names (the hub cleans paths the same way). */
    internal fun clean(name: String): String = name.replace('/', '_').replace('\u0000', '_').trim().let { if (it == "." || it == "..") "_" else it }

    internal fun uniquePath(name: String, seen: MutableSet<String>): String {
        val base = clean(name)
        var path = base
        var n = 2
        while (!seen.add(path)) path = "${base.substringBeforeLast('.')} ($n)${if ('.' in base) "." + base.substringAfterLast('.') else ""}".also { n++ }
        return path
    }

    internal fun matchPartialId(
        sourcesJson: String,
        account: String,
        parts: List<Pair<String, Long>>,
        fetchFiles: (String) -> String?,
    ): String? {
        val sources = JSONObject(sourcesJson).optJSONArray("sources") ?: return null
        val size = parts.sumOf { it.second }
        for (i in 0 until sources.length()) {
            val s = sources.getJSONObject(i)
            if (s.optString("status") != "uploading" || s.optString("accountId") != account || s.optLong("size") != size || s.optInt("files") != parts.size) continue
            val id = s.getString("id")
            val ft = fetchFiles(id) ?: continue
            val files = JSONObject(ft).optJSONArray("files") ?: continue
            val theirs = (0 until files.length()).map { files.getJSONObject(it).let { f -> f.optString("path") to f.optLong("size") } }
            if (parts == theirs) return id
        }
        return null
    }

    /** The hub's unfinished upload of these same files for this account, if there is one: carry it on. */
    private fun findPartial(c: Context, account: String, parts: List<Part>): String? {
        val (code, text) = Hub.request(c, "GET", "/api/imports")
        if (code !in 200..299) throw IOException("The hub didn't answer (${Hub.errorOf(text)}).")
        return matchPartialId(text, account, parts.map { it.path to it.size }) { id ->
            val (fc, ft) = Hub.request(c, "GET", "/api/imports/$id/files")
            if (fc in 200..299) ft else null
        }
    }

    internal fun createBody(account: String, parts: List<Pair<String, Long>>): JSONObject {
        val body = JSONObject().put("accountId", account)
        if (parts.size == 1) body.put("name", parts[0].first).put("size", parts[0].second)
        else body.put("files", JSONArray().also { a -> parts.forEach { a.put(JSONObject().put("path", it.first).put("size", it.second)) } })
        return body
    }

    private fun create(c: Context, account: String, parts: List<Part>): String {
        val body = createBody(account, parts.map { it.path to it.size })
        val (code, text) = Hub.request(c, "POST", "/api/imports", body, 60_000)
        if (code !in 200..299) throw IOException(Hub.errorOf(text).ifEmpty { "The hub refused the upload ($code)." })
        return JSONObject(text).getString("id")
    }
}

/**
 * Sends the job's files a few at a time, each from what the hub already has of it, while an ongoing notification shows
 * how far it got and offers Pause. Android may stop a dataSync service after 6 hours in a day (Android 15); then it
 * pauses, and opening the app carries on.
 */
class UploadService : Service() {
    companion object {
        private const val TAG = "DitherUpload"
        const val ID = 3
        /**
         * How it ended (done, paused, failed), under an id of its own: Android re-posts the service's last progress
         * notification when it leaves the foreground, which would overwrite an outcome posted under the same id.
         */
        const val OUTCOME = 4
        private const val PAUSE = "pause"
        private const val WORKERS = 3
        /** A lost connection is tried again with growing waits, up to this many times in a row, before pausing. */
        private const val TRIES = 12

        @Volatile
        var live: UploadService? = null

        fun start(c: Context) {
            try {
                c.startForegroundService(Intent(c, UploadService::class.java))
            } catch (e: Exception) {
                Log.w(TAG, "upload service not started", e)
                Crashes.note(c, "/android/upload-service", e)
                Uploads.load(c)?.let { j ->
                    if (j.state == "running" || j.state == "listing") {
                        j.state = "paused"
                        Uploads.save(c, j)
                        Push.toPage(Uploads.state(c, j))
                    }
                }
            }
        }

        fun pause(c: Context) {
            val s = live
            if (s != null) s.stop("paused", null)
            else Uploads.load(c)?.let { if (it.state == "running") { it.state = "paused"; Uploads.save(c, it); Push.toPage(Uploads.state(c, it)) } }
        }

        /** The app came to the front: a job Android stopped carries on. */
        fun resumeIfStopped(c: Context) {
            if (live == null && Uploads.load(c)?.state.let { it == "running" || it == "listing" }) start(c)
        }
    }

    /** Per-run state so an older run's queued cleanup can never interfere with a newer run. */
    private class Run(val gen: Long, @Volatile var job: Uploads.Job) {
        val received = AtomicLong(job.received)
        /** Set when the workers should stop sending: a pause, a failure, the end. */
        @Volatile var halt = false
        /** This run's outcome was settled (paused, failed, done); later outcomes are ignored. */
        val settled = AtomicBoolean(false)
    }

    /** Serializes upload runs off the main thread so resume never calls `join()` on the UI thread. */
    private val executor = Executors.newSingleThreadExecutor { r -> Thread(r, "dither-upload") }
    private val genSeq = AtomicLong(0)
    @Volatile private var current: Run? = null
    private var foregrounded = false
    private var lastStartId = 0
    private var cpu: PowerManager.WakeLock? = null
    private var wifi: WifiManager.WifiLock? = null
    private var lastNote = 0L
    private var lastPage = 0L
    private var lastSave = 0L
    private val main = Handler(Looper.getMainLooper())

    fun liveReceived(): Long? = current?.received?.get()

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        Crashes.install(this)
        live = this
        Notifications.channels(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        lastStartId = startId
        val j = Uploads.load(this)
        if (!foreground(j)) {
            if (intent?.action == PAUSE) {
                stop("paused", null)
            } else {
                val r = current
                if (r != null) {
                    stopRun(r, "paused", "Android refused to run the upload in the background. Open the app to carry on.")
                } else {
                    if (j != null && (j.state == "running" || j.state == "listing")) {
                        j.state = "paused"
                        Uploads.save(this, j)
                        Push.toPage(Uploads.state(this, j))
                    }
                    stopSelf(startId)
                }
            }
            return START_NOT_STICKY
        }
        if (intent?.action == PAUSE) {
            stop("paused", null)
            return START_NOT_STICKY
        }
        if (j == null) {
            stopSelf(startId)
            return START_NOT_STICKY
        }
        val existing = current
        if (existing != null && !existing.halt && !existing.settled.get()) return START_NOT_STICKY
        // Halt any prior run without blocking the main thread; the single-threaded executor serializes the new run
        // behind the prior run's unwind, and the new generation prevents any queued finish() from tearing it down.
        existing?.halt = true
        if (j.source != null) j.state = "running"
        j.error = null
        Uploads.save(this, j)
        val run = Run(genSeq.incrementAndGet(), j)
        current = run
        val pm = getSystemService(PowerManager::class.java)
        if (cpu == null) cpu = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "dither:upload").apply { acquire(6 * 3600_000L) }
        @Suppress("DEPRECATION")
        if (wifi == null) wifi = getSystemService(WifiManager::class.java).createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "dither:upload").apply { acquire() }
        executor.execute { run(run) }
        Push.toPage(Uploads.state(this, j))
        return START_NOT_STICKY
    }

    /** Android 15 ends a dataSync service after its daily allowance: pause, and carry on when the app is opened. */
    override fun onTimeout(startId: Int, fgsType: Int) {
        stop("paused", "Android stopped the upload in the background. Open the app to carry on.")
    }

    private fun foreground(j: Uploads.Job?): Boolean {
        getSystemService(NotificationManager::class.java).cancel(OUTCOME)
        val n = note(j, "running")
        if (foregrounded) {
            getSystemService(NotificationManager::class.java).notify(ID, n)
            return true
        }
        return try {
            if (Build.VERSION.SDK_INT >= 29) startForeground(ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC) else startForeground(ID, n)
            foregrounded = true
            true
        } catch (e: Exception) {
            Log.w(TAG, "upload foreground refused", e)
            Crashes.note(this, "/android/upload-service", e)
            false
        }
    }

    /** Pause (or fail) from any thread: the workers stop at their next read, and the job keeps what was sent. */
    fun stop(state: String, error: String?) {
        val r = current
        if (r != null) {
            stopRun(r, state, error)
            return
        }
        val gen = genSeq.get()
        val j = Uploads.load(this)
        if (j != null) {
            j.state = state
            j.error = error
            Uploads.save(this, j)
        }
        main.post { finish(gen, j, state) }
    }

    private fun stopRun(run: Run, state: String, error: String?) {
        run.halt = true
        if (!run.settled.compareAndSet(false, true)) return
        if (run.gen != genSeq.get()) return
        val j = run.job
        j.state = state
        j.error = error
        j.received = run.received.get()
        Uploads.save(this, j)
        main.post { finish(run.gen, j, state) }
    }

    private fun finish(gen: Long, j: Uploads.Job?, state: String) {
        if (gen != genSeq.get()) return
        if (current?.gen == gen) current = null
        release()
        if (state != "done" && Uploads.load(this) == null) {
            // Forgotten on the page meanwhile: nothing to show.
            if (foregrounded) {
                stopForeground(STOP_FOREGROUND_REMOVE)
                foregrounded = false
            }
            getSystemService(NotificationManager::class.java).cancel(OUTCOME)
            Push.toPage(Uploads.state(this, null))
            if (lastStartId != 0) stopSelf(lastStartId) else stopSelf()
            return
        }
        if (foregrounded) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            foregrounded = false
        }
        // A notification saying how it ended, or how to carry on.
        if (j != null) getSystemService(NotificationManager::class.java).notify(OUTCOME, note(j, state))
        Push.toPage(if (state == "done") Uploads.state(this, j, "done") else Uploads.state(this, j))
        if (state == "done") Uploads.clear(this, j)
        if (lastStartId != 0) stopSelf(lastStartId) else stopSelf()
    }

    private fun release() {
        cpu?.takeIf { it.isHeld }?.release()
        wifi?.takeIf { it.isHeld }?.release()
        cpu = null
        wifi = null
    }

    // ---------------------------------------------------------------- sending

    private fun run(run: Run) {
        try {
            if (run.halt || run.gen != genSeq.get()) return
            var j = run.job
            if (j.source == null) {
                j = Uploads.prepare(this, j)
                if (run.halt || run.gen != genSeq.get()) return
                Uploads.save(this, j)
                run.job = j
                Push.toPage(Uploads.state(this, j))
            }
            val (code, text) = Hub.request(this, "GET", "/api/imports/${j.source}/files", null, 30_000)
            if (run.halt || run.gen != genSeq.get()) return
            if (code == 404) return stopRun(run, "error", "The hub no longer has this upload.")
            if (code !in 200..299) throw IOException(Hub.errorOf(text))
            val files = JSONObject(text).getJSONArray("files")
            val have = LongArray(j.parts.size) { if (it < files.length()) files.getJSONObject(it).optLong("received") else 0 }
            run.received.set(have.sum())
            progress(run, j)
            val next = AtomicInteger(0)
            val failLock = Any()
            var failure: Exception? = null
            val threads = (0 until WORKERS).map {
                Thread {
                    try {
                        while (!run.halt) {
                            val i = next.getAndIncrement()
                            if (i >= j.parts.size) break
                            if (have[i] < j.parts[i].size || j.parts[i].size == 0L) send(run, j, i, have[i])
                        }
                    } catch (e: Exception) {
                        synchronized(failLock) { if (failure == null) failure = e }
                        run.halt = true
                    }
                }.also { t -> t.start() }
            }
            threads.forEach { it.join() }
            failure?.let { throw it }
            stopRun(run, if (run.halt) "paused" else "done", null)
        } catch (e: Fatal) {
            stopRun(run, "error", e.message)
        } catch (e: Exception) {
            Log.w(TAG, "upload stopped", e)
            if (run.job.source == null) return stopRun(run, "error", e.message ?: "The picked files could not be listed.")
            stopRun(run, "paused", "Lost the hub: ${e.message ?: e.javaClass.simpleName}. Carry on when it's back.")
        }
    }

    private class Fatal(message: String) : Exception(message)

    /** One file, from `from`, a piece at a time. A refused offset is followed; a lost connection is tried again. */
    private fun send(run: Run, j: Uploads.Job, index: Int, from: Long) {
        val part = j.parts[index]
        var offset = from
        var failures = 0
        var input: InputStream? = null
        val buf = ByteArray(64 * 1024)
        try {
            while (!run.halt && (offset < part.size || (part.size == 0L && offset == 0L))) {
                if (input == null) input = openAt(part.uri, offset)
                val len = Uploads.nextPieceLength(part.size, offset)
                val hub = Hub.origin(this) ?: throw Fatal("No hub is set.")
                val conn = URL("$hub/api/imports/${j.source}/data?file=$index&offset=$offset").openConnection() as HttpURLConnection
                Hub.authorize(conn, hub)
                var sent = 0
                try {
                    conn.instanceFollowRedirects = false
                    conn.requestMethod = "PUT"
                    conn.connectTimeout = 20_000
                    conn.readTimeout = 120_000
                    conn.doOutput = true
                    conn.setFixedLengthStreamingMode(len)
                    conn.setRequestProperty("content-type", "application/octet-stream")
                    conn.outputStream.use { out ->
                        while (sent < len) {
                            if (run.halt) throw IOException("stopped")
                            val n = input.read(buf, 0, minOf(buf.size, len - sent))
                            if (n < 0) throw Fatal("${part.path} got shorter since it was picked.")
                            out.write(buf, 0, n)
                            sent += n
                        }
                    }
                    val code = conn.responseCode
                    val text = (if (code in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
                    when (val outcome = Uploads.classifyPieceResponse(code, text)) {
                        Uploads.PieceResponse.Ok -> {
                            offset += len
                            run.received.addAndGet(len.toLong())
                            failures = 0
                            progress(run, j)
                            if (part.size == 0L) break
                        }
                        is Uploads.PieceResponse.Conflict -> {
                            val at = outcome.received
                            if (at != null) {
                                // The hub has a different amount (a piece cut off midway): go on from there.
                                run.received.addAndGet(at - offset)
                                offset = at
                                input.close()
                                input = null
                            } else {
                                return // already complete: the hub is checking it
                            }
                        }
                        Uploads.PieceResponse.Gone -> throw Fatal("The hub no longer has this upload.")
                        is Uploads.PieceResponse.ClientError -> throw Fatal(outcome.message)
                        is Uploads.PieceResponse.Retryable -> throw IOException(outcome.message)
                    }
                } catch (e: IOException) {
                    if (run.halt) return
                    input?.close()
                    input = null
                    if (++failures > TRIES) throw e
                    Log.i(TAG, "piece failed (${e.message}), trying again")
                    val waitMs = Uploads.retryBackoffMs(failures)
                    val deadline = SystemClock.elapsedRealtime() + waitMs
                    while (!run.halt && SystemClock.elapsedRealtime() < deadline) {
                        try {
                            Thread.sleep(minOf(250L, deadline - SystemClock.elapsedRealtime()).coerceAtLeast(1L))
                        } catch (_: InterruptedException) {
                            break
                        }
                    }
                } finally {
                    conn.disconnect()
                }
            }
        } finally {
            input?.close()
        }
    }

    /** The file from `offset`: seeking when the provider gives a real file, skipping otherwise. */
    private fun openAt(uri: Uri, offset: Long): InputStream {
        val fd = contentResolver.openFileDescriptor(uri, "r") ?: throw Fatal("A picked file can no longer be read.")
        val s = ParcelInput(fd)
        if (offset > 0) {
            try {
                s.channel.position(offset)
            } catch (e: IOException) {
                var left = offset
                while (left > 0) {
                    val n = s.skip(left)
                    if (n <= 0) throw IOException("could not skip to $offset")
                    left -= n
                }
            }
        }
        return s
    }

    private class ParcelInput(private val fd: android.os.ParcelFileDescriptor) : FileInputStream(fd.fileDescriptor) {
        override fun close() {
            super.close()
            fd.close()
        }
    }

    @Synchronized
    private fun progress(run: Run, j: Uploads.Job) {
        if (run.halt || run.gen != genSeq.get()) return
        val now = SystemClock.elapsedRealtime()
        if (now - lastNote > 1000) {
            lastNote = now
            getSystemService(NotificationManager::class.java).notify(ID, note(j, "running", run.received.get()))
        }
        if (now - lastPage > 500) {
            lastPage = now
            Push.toPage(Uploads.state(this, j))
        }
        // Kept now and then, so the page shows about where a stopped process got to.
        if (now - lastSave > 10_000) {
            lastSave = now
            j.received = run.received.get()
            Uploads.save(this, j)
        }
    }

    private fun note(j: Uploads.Job?, state: String, liveGot: Long? = null): Notification {
        val size = j?.size ?: 0
        val got = if (state == "running") liveGot ?: current?.received?.get() ?: j?.received ?: 0 else j?.received ?: 0
        val b = Notification.Builder(this, Notifications.UPLOADS)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(getColor(R.color.accent))
            .setContentIntent(Notifications.open(this, j?.let { "/accounts/${it.account}" }, ID))
            .setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
            .setOnlyAlertOnce(true)
        val amount = "${Uploads.formatBytes(got)} of ${Uploads.formatBytes(size)}"
        when (state) {
            "running" -> {
                b.setContentTitle(if (j?.source == null) "Getting the upload ready" else "Uploading ${j.name}").setContentText(amount).setOngoing(true)
                    .setProgress(1000, Uploads.progressPermille(got, size), j == null)
                val pi = PendingIntent.getService(this, 1, Intent(this, UploadService::class.java).setAction(PAUSE), PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
                b.addAction(Notification.Action.Builder(null, "Pause", pi).build())
            }
            "done" -> b.setContentTitle("Uploaded ${j?.name}").setContentText("${Uploads.formatBytes(size)} on the hub, which is checking it now.").setAutoCancel(true)
            "paused" -> b.setContentTitle("Upload paused: ${j?.name}").setContentText(j?.error ?: "$amount. Open the account in dither to carry on.").setAutoCancel(true)
            else -> b.setContentTitle("Upload stopped: ${j?.name}").setContentText(j?.error ?: amount).setAutoCancel(true)
        }
        return b.build()
    }

    override fun onDestroy() {
        val r = current
        if (r != null && !r.settled.get()) stopRun(r, "paused", null)
        executor.shutdownNow()
        release()
        if (foregrounded) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            foregrounded = false
        }
        live = null
        super.onDestroy()
    }
}
