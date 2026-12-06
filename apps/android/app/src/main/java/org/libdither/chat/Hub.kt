package org.libdither.chat

import android.content.Context
import android.net.Uri
import android.webkit.CookieManager
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/** Which hub this app talks to, and the few calls the app makes to it itself (push registration, replies). */
object Hub {
    private const val PREFS = "dither"

    fun prefs(c: Context) = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /** The primary hub origin, like https://chat.example.net, or null before the first run's setup. */
    fun origin(c: Context): Uri? = prefs(c).getString("hub", null)?.let(Uri::parse)

    fun setOrigin(c: Context, origin: Uri) = prefs(c).edit().putString("hub", origin.toString()).apply()

    /** Optional fallback hub origin (e.g. a tailnet address when the primary public tunnel is unreachable). */
    fun fallback(c: Context): Uri? = prefs(c).getString("hub_fallback", null)?.let(Uri::parse)

    fun setFallback(c: Context, origin: Uri?) {
        val e = prefs(c).edit()
        if (origin == null) e.remove("hub_fallback") else e.putString("hub_fallback", origin.toString())
        e.apply()
    }

    /** Configured origins in preference order: primary first, then fallback if distinct. */
    fun origins(c: Context): List<Uri> {
        val primary = origin(c) ?: return emptyList()
        val fb = fallback(c)?.takeUnless { sameOrigin(it, primary) }
        return if (fb != null) listOf(primary, fb) else listOf(primary)
    }

    /** The configured origin matching `u`, or null if `u` is not one of this app's configured hub origins. */
    fun matchOrigin(c: Context, u: Uri?): Uri? = if (u == null) null else origins(c).firstOrNull { sameOrigin(u, it) }

    /** What was typed, as an origin: scheme, host, port. https unless it says otherwise. */
    fun normalize(input: String): Uri? {
        val s = input.trim().trimEnd('/')
        if (s.isEmpty()) return null
        val u = Uri.parse(if ("://" in s) s else "https://$s")
        if (u.scheme != "https" && u.scheme != "http") return null
        val host = u.host ?: return null
        return Uri.Builder().scheme(u.scheme).encodedAuthority(if (u.port > 0) "$host:${u.port}" else host).build()
    }

    fun sameOrigin(a: Uri, b: Uri?): Boolean =
        b != null && a.scheme == b.scheme && a.host.equals(b.host, true) && effectivePort(a) == effectivePort(b)

    private fun effectivePort(u: Uri) = if (u.port > 0) u.port else if (u.scheme == "https") 443 else 80

    /**
     * The hub is behind its login (docs/login.md): the app's own requests carry the page's session, the WebView's
     * cookie for the hub, and the hub's origin as their Origin, as the page's own requests do. Signed out, the hub
     * answers 401 and the page shows its sign-in.
     */
    fun authorize(conn: HttpURLConnection, origin: Uri) {
        runCatching { CookieManager.getInstance().getCookie(origin.toString()) }.getOrNull()?.takeIf { it.isNotEmpty() }?.let { conn.setRequestProperty("Cookie", it) }
        conn.setRequestProperty("Origin", origin.toString())
    }

    /** A request from the app itself, not the page, with the page's session (authorize). Retries fallback on network error. */
    fun request(c: Context, method: String, path: String, body: JSONObject? = null, timeoutMs: Int = 15_000): Pair<Int, String> {
        val list = origins(c)
        if (list.isEmpty()) return 0 to "no hub"
        var lastErr: IOException? = null
        for (origin in list) {
            try {
                return requestTo(origin, method, path, body, timeoutMs)
            } catch (e: IOException) {
                lastErr = e
            }
        }
        throw lastErr!!
    }

    private fun requestTo(origin: Uri, method: String, path: String, body: JSONObject?, timeoutMs: Int): Pair<Int, String> {
        val conn = URL("$origin$path").openConnection() as HttpURLConnection
        authorize(conn, origin)
        try {
            conn.requestMethod = method
            conn.connectTimeout = timeoutMs
            conn.readTimeout = timeoutMs
            if (body != null) {
                conn.doOutput = true
                conn.setRequestProperty("content-type", "application/json")
                conn.outputStream.use { it.write(body.toString().toByteArray()) }
            }
            val code = conn.responseCode
            val text = (if (code in 200..299) conn.inputStream else conn.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
            return code to text
        } finally {
            conn.disconnect()
        }
    }

    /** A GET from the hub as bytes (a notification's picture), or null. `path` is a hub path like /media/... */
    fun bytes(c: Context, path: String, timeoutMs: Int = 15_000): ByteArray? {
        if (!path.startsWith("/")) return null
        for (origin in origins(c)) {
            val conn = URL("$origin$path").openConnection() as HttpURLConnection
            authorize(conn, origin)
            try {
                conn.connectTimeout = timeoutMs
                conn.readTimeout = timeoutMs
                if (conn.responseCode !in 200..299) return null
                return conn.inputStream.use { it.readBytes() }
            } catch (_: IOException) {
                // Try fallback origin if configured.
            } finally {
                conn.disconnect()
            }
        }
        return null
    }

    fun errorOf(text: String): String = runCatching { JSONObject(text).optString("error") }.getOrNull()?.takeIf { it.isNotEmpty() } ?: text.take(200)
}
