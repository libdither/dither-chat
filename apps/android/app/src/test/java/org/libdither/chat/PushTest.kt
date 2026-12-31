package org.libdither.chat

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.unifiedpush.android.connector.FailedReason

class PushTest {
    @Test
    fun errorAndStatusJson_buildExpectedWirePayloads() {
        val err = Push.error("broken")
        assertEquals("push.error", err.getString("t"))
        assertEquals("broken", err.getString("error"))

        val unsubscribed = Push.statusJson(null, null, null)
        assertEquals("push", unsubscribed.getString("t"))
        assertTrue(unsubscribed.isNull("endpoint"))
        assertFalse(unsubscribed.has("p256dh"))

        val subscribed = Push.statusJson("https://push.example.net/up/1", "pubKeyB64", "authB64")
        assertEquals("push", subscribed.getString("t"))
        assertEquals("https://push.example.net/up/1", subscribed.getString("endpoint"))
        assertEquals("pubKeyB64", subscribed.getString("p256dh"))
        assertEquals("authB64", subscribed.getString("auth"))
    }

    @Test
    fun subscribeBody_includesKeysModelAndClearsFlag() {
        val body = Push.subscribeBody("https://push.example.net/up/abc", "k_pub", "k_auth", "Pixel 9")
        assertEquals("Android app, Pixel 9", body.getString("label"))
        assertTrue(body.getBoolean("clears"))
        val sub = body.getJSONObject("subscription")
        assertEquals("https://push.example.net/up/abc", sub.getString("endpoint"))
        val keys = sub.getJSONObject("keys")
        assertEquals("k_pub", keys.getString("p256dh"))
        assertEquals("k_auth", keys.getString("auth"))
    }

    @Test
    fun renewalNamesOnlyADifferentPreviousEndpoint() {
        fun body(old: String?) = Push.subscribeBody("new", "public", "auth", "Test", old)
        assertEquals("old", body("old").getString("oldEndpoint"))
        assertFalse(body("new").has("oldEndpoint"))
        assertFalse(body(null).has("oldEndpoint"))
    }

    @Test
    fun refusalError_preservesAllowlistServerAndHttpHint() {
        val withServer = Push.refusalError("""{"error":"push server not allowed","server":"push.example.net","http":true}""")
        assertEquals("push.error", withServer.getString("t"))
        assertEquals("The hub did not take this device's endpoint: push server not allowed", withServer.getString("error"))
        assertEquals("push.example.net", withServer.getString("server"))
        assertTrue(withServer.getBoolean("http"))

        val httpsServer = Push.refusalError("""{"error":"blocked","server":"ntfy.example.net"}""")
        assertEquals("ntfy.example.net", httpsServer.getString("server"))
        assertFalse(httpsServer.getBoolean("http"))

        val plain = Push.refusalError("gateway timeout")
        assertEquals("The hub did not take this device's endpoint: gateway timeout", plain.getString("error"))
        assertFalse(plain.has("server"))
    }

    @Test
    fun failedError_mapsDistributorReasonsAndOpenAction() {
        val net = Push.failedError(FailedReason.NETWORK, "io.heckel.ntfy")
        assertTrue(net.getString("error").contains("online"))
        assertFalse(net.has("action"))

        val actionWithPkg = Push.failedError(FailedReason.ACTION_REQUIRED, "io.heckel.ntfy")
        assertEquals("open", actionWithPkg.getString("action"))
        assertEquals("io.heckel.ntfy", actionWithPkg.getString("pkg"))

        val actionWithoutPkg = Push.failedError(FailedReason.ACTION_REQUIRED, null)
        assertFalse(actionWithoutPkg.has("action"))
        assertFalse(actionWithoutPkg.has("pkg"))

        val vapid = Push.failedError(FailedReason.VAPID_REQUIRED, "io.heckel.ntfy")
        assertTrue(vapid.getString("error").contains("VAPID"))

        val internal = Push.failedError(FailedReason.INTERNAL_ERROR, null)
        assertTrue(internal.getString("error").contains("INTERNAL_ERROR"))
    }

    @Test
    fun parsePayload_dropsUnencryptedAndMalformedPayloads() {
        val bytes = """{"title":"Ada","body":"hello"}""".toByteArray(Charsets.UTF_8)
        assertNull(Push.parsePayload(decrypted = false, content = bytes))

        val parsed = Push.parsePayload(decrypted = true, content = bytes)
        assertNotNull(parsed)
        assertEquals("Ada", parsed!!.getString("title"))
        assertEquals("hello", parsed.getString("body"))

        assertNull(Push.parsePayload(decrypted = true, content = "not json".toByteArray()))
        assertNull(Push.parsePayload(decrypted = true, content = ByteArray(0)))
    }

    @Test
    fun arrivedEventAndTestConfirmationId_routeOnlyMatchingPayloads() {
        assertNull(Push.arrivedEvent(emptyList()))
        val ev = Push.arrivedEvent(listOf(JSONObject().put("key", "m:1"), JSONObject().put("key", "c:cnv_1")))
        assertNotNull(ev)
        assertEquals("arrived", ev!!.getString("t"))
        assertEquals(2, ev.getJSONArray("list").length())
        assertEquals("m:1", ev.getJSONArray("list").getJSONObject(0).getString("key"))

        assertEquals("dev_42", Push.testConfirmationId(JSONObject().put("test", true).put("device", "dev_42")))
        assertNull(Push.testConfirmationId(JSONObject().put("test", false).put("device", "dev_42")))
        assertNull(Push.testConfirmationId(JSONObject().put("test", true).put("device", "")))
        assertNull(Push.testConfirmationId(JSONObject().put("device", "dev_42")))
    }
}
