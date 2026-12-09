package org.libdither.chat

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID

/**
 * What took the app down, or nearly did, for the hub's errors.ndjson (docs/android.md, "Crashes"). A crash kills the
 * process before anything can be sent, so it is written atomically to a file here and handed to the next page that
 * says hello, which posts it to /api/errors as app `android`.
 *
 * Deletion is two-phase: [list] returns persisted crash records (each carrying a stable `id`) without removing them,
 * and [done] removes only the acknowledged IDs after the web page confirms upload. That way a crash or disconnect
 * mid-upload never loses crash logs.
 *
 * Kept: the exception's class, message and frames (the app's own code and Android's, never a page's content), exits
 * Android recorded (ANR, native crash, the renderer) by reason and description, and errors caught on purpose that
 * should not happen. At most [MAX] wait at a time.
 */
object Crashes {
    private const val TAG = "DitherCrashes"
    private const val FILE = "crashes.json"
    private const val MAX = 20
    private const val FRAMES = 12
    @Volatile
    private var installed = false

    /** Writes an uncaught exception down before Android's own handler ends the process. Once per process. */
    fun install(c: Context) {
        if (installed) return
        installed = true
        val app = c.applicationContext
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { t, e ->
            runCatching { add(app, report("/android/uncaught", e, "thread ${t.name}")) }
            previous?.uncaughtException(t, e)
        }
    }

    /** An error the app caught and went on from, which should still not happen. */
    fun note(c: Context, where: String, e: Throwable) = runCatching { add(c.applicationContext, report(where, e, null)) }

    /** The page's renderer died on its own (not reclaimed for memory, which is Android's to do). */
    fun rendererCrashed(c: Context) = runCatching {
        add(
            c.applicationContext,
            JSONObject()
                .put("where", "/android/renderer")
                .put("name", "RendererCrash")
                .put("message", "the page's renderer process crashed; the app reloaded the page")
                .put("at", System.currentTimeMillis()),
        )
    }

    /** Exits Android recorded since the last look that were not the app's own choosing (11+). */
    fun collectExits(c: Context) {
        if (Build.VERSION.SDK_INT < 30) return
        runCatching {
            val prefs = Hub.prefs(c)
            val since = prefs.getLong("crashes.exitsSeen", 0)
            val exits = c.getSystemService(ActivityManager::class.java).getHistoricalProcessExitReasons(c.packageName, 0, 10)
            var newest = since
            for (x in exits) {
                if (x.timestamp <= since) continue
                newest = maxOf(newest, x.timestamp)
                // A Java crash is in the file already, with its stack; this list says only that it happened.
                val name = when (x.reason) {
                    ApplicationExitInfo.REASON_ANR -> "ANR"
                    ApplicationExitInfo.REASON_CRASH_NATIVE -> "NativeCrash"
                    ApplicationExitInfo.REASON_INITIALIZATION_FAILURE -> "InitializationFailure"
                    ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "ExcessiveResourceUsage"
                    else -> null
                } ?: continue
                add(
                    c,
                    JSONObject()
                        .put("where", "/android/exit")
                        .put("name", name)
                        .put("message", (x.description ?: name).take(300))
                        .put("at", x.timestamp)
                        .put("process", x.processName ?: ""),
                )
            }
            if (since == 0L && newest == 0L) newest = System.currentTimeMillis()
            if (newest != since) prefs.edit().putLong("crashes.exitsSeen", newest).apply()
        }.onFailure { Log.w(TAG, "exit reasons", it) }
    }

    /**
     * Non-destructive read of waiting crash reports, each guaranteed to have a stable string `id`.
     * Persisted entries stay on disk until acknowledged via [done].
     */
    fun list(c: Context): JSONArray = list(File(c.filesDir, FILE))

    /**
     * Legacy destructive read-and-delete of waiting crash reports, used when an older web page omits
     * `crashAck` in `hello` so it does not re-upload the same crashes in a loop.
     */
    fun take(c: Context): JSONArray = take(File(c.filesDir, FILE))

    /** Reads waiting crashes non-destructively when [crashAck] is negotiated, or destructively for older pages. */
    fun pending(c: Context, crashAck: Boolean): JSONArray = pending(File(c.filesDir, FILE), crashAck)

    /** Removes only crashes whose `id` is in [ids]; deletes the file once empty. Returns count removed. */
    fun done(c: Context, ids: Collection<String>): Int = done(File(c.filesDir, FILE), ids)

    internal fun pending(f: File, crashAck: Boolean): JSONArray = if (crashAck) list(f) else take(f)

    internal fun take(f: File): JSONArray {
        synchronized(this) {
            val list = read(f)
            f.delete()
            return list
        }
    }

    internal fun list(f: File): JSONArray {
        synchronized(this) {
            val list = read(f)
            var backfilled = false
            for (i in 0 until list.length()) {
                val item = list.optJSONObject(i) ?: continue
                if (item.optString("id").isEmpty()) {
                    item.put("id", newId())
                    backfilled = true
                }
            }
            if (backfilled && list.length() > 0) writeAtomic(f, list.toString())
            return list
        }
    }

    internal fun done(f: File, ids: Collection<String>): Int {
        if (ids.isEmpty()) return 0
        val ack = ids.toHashSet()
        synchronized(this) {
            val list = read(f)
            if (list.length() == 0) return 0
            val keep = JSONArray()
            var removed = 0
            for (i in 0 until list.length()) {
                val item = list.optJSONObject(i) ?: continue
                val id = item.optString("id")
                if (id.isNotEmpty() && id in ack) removed++ else keep.put(item)
            }
            if (removed == 0) return 0
            if (keep.length() == 0) f.delete() else writeAtomic(f, keep.toString())
            return removed
        }
    }

    private fun report(where: String, e: Throwable, note: String?): JSONObject {
        // The innermost cause says what happened; its frames say where.
        var root = e
        while (root.cause != null && root.cause !== root) root = root.cause!!
        val frames = JSONArray()
        for (f in (if (root.stackTrace.isNotEmpty()) root.stackTrace else e.stackTrace).take(FRAMES)) frames.put("at $f")
        if (root !== e) frames.put("via ${e.javaClass.name}: ${(e.message ?: "").take(200)}")
        return JSONObject()
            .put("where", where)
            .put("name", root.javaClass.simpleName.ifEmpty { "Throwable" })
            .put("message", (root.message ?: root.javaClass.name).take(300))
            .put("stack", frames)
            .put("at", System.currentTimeMillis())
            .also { if (note != null) it.put("note", note) }
    }

    private fun add(c: Context, r: JSONObject) = add(File(c.filesDir, FILE), r, Build.VERSION.SDK_INT)

    internal fun add(f: File, r: JSONObject, sdkInt: Int): String? {
        synchronized(this) {
            val list = read(f)
            if (list.length() >= MAX) return null
            val id = r.optString("id").ifEmpty { newId() }
            r.put("id", id).put("sdk", sdkInt)
            list.put(r)
            writeAtomic(f, list.toString())
            return id
        }
    }

    private fun newId(): String = "cr_" + UUID.randomUUID().toString()

    private fun writeAtomic(target: File, text: String) {
        val dir = target.parentFile ?: File(".")
        dir.mkdirs()
        val tmp = File.createTempFile("crashes-", ".tmp", dir)
        try {
            tmp.writeText(text)
            if (!tmp.renameTo(target)) {
                // Fallback on filesystems where renameTo fails across existing target.
                target.writeText(text)
                tmp.delete()
            }
        } catch (e: Throwable) {
            tmp.delete()
            throw e
        }
    }

    private fun read(f: File): JSONArray = runCatching { JSONArray(f.readText()) }.getOrElse { JSONArray() }
}
