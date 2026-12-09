package org.libdither.chat

import com.sun.net.httpserver.HttpServer
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.URL
import java.util.concurrent.Executors

class HubTest {
    private lateinit var server: HttpServer
    private lateinit var baseUrl: String

    @Before
    fun setUp() {
        server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.executor = Executors.newCachedThreadPool()
        baseUrl = "http://127.0.0.1:${server.address.port}"
    }

    @After
    fun tearDown() {
        server.stop(0)
    }

    @Test
    fun prepareNormalizeInputAndNormalizeParts_preserveUriParseSemantics() {
        assertEquals("https://chat.example.net", Hub.prepareNormalizeInput("chat.example.net"))
        assertEquals("https://chat.example.net", Hub.prepareNormalizeInput("  chat.example.net///  "))
        assertEquals("https://my_hub.lan:8443", Hub.prepareNormalizeInput("my_hub.lan:8443/"))
        assertEquals("https://café.example.net", Hub.prepareNormalizeInput("café.example.net"))
        assertEquals("http://127.0.0.1:8080/chat", Hub.prepareNormalizeInput("http://127.0.0.1:8080/chat/"))
        assertEquals("ftp://chat.example.net", Hub.prepareNormalizeInput("ftp://chat.example.net"))
        assertNull(Hub.prepareNormalizeInput(""))
        assertNull(Hub.prepareNormalizeInput("   "))
        assertNull(Hub.prepareNormalizeInput("///"))

        assertEquals("https" to "chat.example.net", Hub.normalizeParts("https", "chat.example.net", -1))
        assertEquals("https" to "chat.example.net:8443", Hub.normalizeParts("https", "chat.example.net", 8443))
        assertEquals("http" to "127.0.0.1:8080", Hub.normalizeParts("http", "127.0.0.1", 8080))
        assertEquals("https" to "my_hub.lan", Hub.normalizeParts("https", "my_hub.lan", -1))
        assertEquals("https" to "café.example.net", Hub.normalizeParts("https", "café.example.net", -1))
        assertEquals("http" to "[::1]:8080", Hub.normalizeParts("http", "[::1]", 8080))
        assertEquals("https" to "Example.COM", Hub.normalizeParts("https", "Example.COM", 0))

        assertNull(Hub.normalizeParts("HTTP", "chat.example.net", -1))
        assertNull(Hub.normalizeParts("HTTPS", "chat.example.net", -1))
        assertNull(Hub.normalizeParts("ftp", "chat.example.net", -1))
        assertNull(Hub.normalizeParts("javascript", "chat.example.net", -1))
        assertNull(Hub.normalizeParts(null, "chat.example.net", -1))
        assertNull(Hub.normalizeParts("https", null, -1))
    }

    @Test
    fun sameOrigin_matchesEffectivePortAndCaseInsensitiveHost() {
        assertTrue(Hub.sameOrigin("https", "chat.example.net", -1, "https", "CHAT.EXAMPLE.NET", 443))
        assertTrue(Hub.sameOrigin("http", "chat.example.net", 80, "http", "chat.example.net", -1))
        assertTrue(Hub.sameOrigin("https", "my_hub.lan", 8443, "https", "MY_HUB.LAN", 8443))
        assertTrue(Hub.sameOrigin("https", "café.example.net", -1, "https", "café.example.net", 443))

        assertFalse(Hub.sameOrigin("https", "chat.example.net", -1, "http", "chat.example.net", -1))
        assertFalse(Hub.sameOrigin("https", "chat.example.net", -1, "https", "chat.example.net", 8443))
        assertFalse(Hub.sameOrigin("https", "chat.example.net", -1, "https", "other.example.net", -1))
        assertFalse(Hub.sameOrigin("https", "chat.example.net", -1, "HTTPS", "chat.example.net", -1))
        assertFalse(Hub.sameOrigin("https", "chat.example.net", -1, null, "chat.example.net", -1))
        assertFalse(Hub.sameOrigin("https", "chat.example.net", -1, "https", null, -1))
        assertFalse(Hub.sameOrigin(null, "chat.example.net", -1, null, "chat.example.net", -1))
        assertFalse(Hub.sameOrigin("https", null, -1, "https", null, -1))
    }

    @Test
    fun errorOf_extractsJsonErrorOrTruncatesRawBody() {
        assertEquals("unauthorized", Hub.errorOf("""{"error":"unauthorized","code":401}"""))
        assertEquals("""{"error":""}""", Hub.errorOf("""{"error":""}"""))
        assertEquals("plain failure", Hub.errorOf("plain failure"))
        val longBody = "x".repeat(300)
        assertEquals(200, Hub.errorOf(longBody).length)
    }

    @Test
    fun splitTimeout_boundsConnectReadAndRejectsTinyBudgets() {
        assertNull(Hub.splitTimeout(100, 1))
        assertNull(Hub.splitTimeout(500, 0))
        assertNull(Hub.splitTimeout(500, -1))

        val tight = Hub.splitTimeout(120, 2)!!
        assertEquals(50, tight.first)
        assertEquals(50, tight.second)

        val large = Hub.splitTimeout(20_000, 1)!!
        assertEquals(3_000, large.first)
        assertEquals(17_000, large.second)
    }

    @Test
    fun applyHeaders_setsOriginAndNonEmptyCookieOnly() {
        class RecordingConnection : HttpURLConnection(URL("https://chat.example.net/api/ping")) {
            val headers = LinkedHashMap<String, String>()
            override fun setRequestProperty(key: String?, value: String?) {
                if (key != null && value != null) headers[key] = value
            }
            override fun connect() {}
            override fun disconnect() {}
            override fun usingProxy(): Boolean = false
        }

        val withCookie = RecordingConnection()
        Hub.applyHeaders(withCookie, "https://chat.example.net", "session=abc123")
        assertEquals("https://chat.example.net", withCookie.headers["Origin"])
        assertEquals("session=abc123", withCookie.headers["Cookie"])

        val withoutCookie = RecordingConnection()
        Hub.applyHeaders(withoutCookie, "https://chat.example.net", "")
        assertEquals("https://chat.example.net", withoutCookie.headers["Origin"])
        assertFalse(withoutCookie.headers.containsKey("Cookie"))

        val nullCookie = RecordingConnection()
        Hub.applyHeaders(nullCookie, "https://chat.example.net", null)
        assertEquals("https://chat.example.net", nullCookie.headers["Origin"])
        assertFalse(nullCookie.headers.containsKey("Cookie"))
    }

    @Test
    fun requestAcrossOrigins_sendsHeadersBodyDoesNotFollowRedirectsAndHandlesErrors() {
        var seenMethod: String? = null
        var seenCookie: String? = null
        var seenContentType: String? = null
        var seenBody: String? = null

        server.createContext("/api/echo") { ex ->
            seenMethod = ex.requestMethod
            seenCookie = ex.requestHeaders.getFirst("Cookie")
            seenContentType = ex.requestHeaders.getFirst("Content-Type")
            seenBody = ex.requestBody.bufferedReader().readText()
            val out = """{"ok":true}""".toByteArray()
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.sendResponseHeaders(200, out.size.toLong())
            ex.responseBody.use { it.write(out) }
        }
        server.createContext("/api/redirect") { ex ->
            ex.responseHeaders.add("Location", "$baseUrl/api/echo")
            ex.sendResponseHeaders(302, -1)
            ex.close()
        }
        server.createContext("/api/fail") { ex ->
            val out = """{"error":"bad request"}""".toByteArray()
            ex.sendResponseHeaders(400, out.size.toLong())
            ex.responseBody.use { it.write(out) }
        }
        server.start()

        assertEquals(0 to "no hub", Hub.requestAcrossOrigins(emptyList(), "GET", "/api/echo"))

        val (code, text) = Hub.requestAcrossOrigins(
            listOf(baseUrl),
            "POST",
            "/api/echo",
            JSONObject().put("hello", "world"),
            cookieFor = { "session=abc123" },
        )
        assertEquals(200, code)
        assertEquals("""{"ok":true}""", text)
        assertEquals("POST", seenMethod)
        assertEquals("session=abc123", seenCookie)
        assertEquals("application/json", seenContentType)
        assertEquals("world", JSONObject(seenBody!!).getString("hello"))

        // Must never follow 302 redirects so session cookies cannot leak to another host.
        val (redirCode, _) = Hub.requestAcrossOrigins(listOf(baseUrl), "GET", "/api/redirect")
        assertEquals(302, redirCode)

        // Error stream is returned for non-2xx responses.
        val (errCode, errText) = Hub.requestAcrossOrigins(listOf(baseUrl), "GET", "/api/fail")
        assertEquals(400, errCode)
        assertEquals("bad request", Hub.errorOf(errText))
    }

    @Test
    fun requestAcrossOrigins_fallsBackOnNetworkFailureAndThrowsWhenAllFail() {
        server.createContext("/api/ping") { ex ->
            val out = "pong".toByteArray()
            ex.sendResponseHeaders(200, out.size.toLong())
            ex.responseBody.use { it.write(out) }
        }
        server.start()

        // Reserve and immediately close a local port so connecting to it refuses immediately.
        val deadPort = ServerSocket(0).use { it.localPort }
        val deadOrigin = "http://127.0.0.1:$deadPort"

        val (code, body) = Hub.requestAcrossOrigins(
            listOf(deadOrigin, baseUrl),
            "GET",
            "/api/ping",
            timeoutMs = 4_000,
            capTotal = true,
        )
        assertEquals(200, code)
        assertEquals("pong", body)

        var threw = false
        try {
            Hub.requestAcrossOrigins(listOf(deadOrigin), "GET", "/api/ping", timeoutMs = 2_000)
        } catch (_: IOException) {
            threw = true
        }
        assertTrue(threw)
    }

    @Test
    fun bytesAcrossOrigins_validatesPathEnforcesCapsAndFallsBack() {
        val small = byteArrayOf(1, 2, 3, 4, 5)
        val large = ByteArray(128) { it.toByte() }
        server.createContext("/media/small") { ex ->
            ex.sendResponseHeaders(200, small.size.toLong())
            ex.responseBody.use { it.write(small) }
        }
        server.createContext("/media/large") { ex ->
            ex.sendResponseHeaders(200, large.size.toLong())
            ex.responseBody.use { it.write(large) }
        }
        server.createContext("/media/chunked") { ex ->
            // 0 tells HttpServer to use chunked transfer encoding (contentLengthLong == -1).
            ex.sendResponseHeaders(200, 0)
            ex.responseBody.use { it.write(large) }
        }
        server.createContext("/media/missing") { ex ->
            ex.sendResponseHeaders(404, -1)
            ex.close()
        }
        server.start()

        val deadPort = ServerSocket(0).use { it.localPort }
        val deadOrigin = "http://127.0.0.1:$deadPort"

        // Relative paths without leading slash are rejected before connecting.
        assertNull(Hub.bytesAcrossOrigins(listOf(baseUrl), "media/small"))
        assertNull(Hub.bytesAcrossOrigins(listOf(baseUrl), "https://evil.example/x"))

        // Falls back from dead primary to live fallback.
        val fetched = Hub.bytesAcrossOrigins(listOf(deadOrigin, baseUrl), "/media/small", maxBytes = 16)
        assertNotNull(fetched)
        assertArrayEquals(small, fetched)

        // Content-Length cap and streaming chunked cap both return null.
        assertNull(Hub.bytesAcrossOrigins(listOf(baseUrl), "/media/large", maxBytes = 64))
        assertNull(Hub.bytesAcrossOrigins(listOf(baseUrl), "/media/chunked", maxBytes = 64))
        assertArrayEquals(large, Hub.bytesAcrossOrigins(listOf(baseUrl), "/media/chunked", maxBytes = 128))

        // Non-2xx returns null.
        assertNull(Hub.bytesAcrossOrigins(listOf(baseUrl), "/media/missing"))

        // Direct readCapped sanity check for empty stream.
        assertArrayEquals(ByteArray(0), Hub.readCapped(ByteArrayInputStream(ByteArray(0)), 0))
    }
}
