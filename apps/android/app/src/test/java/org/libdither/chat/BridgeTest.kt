package org.libdither.chat

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BridgeTest {
    private class RecordingHandler : Bridge.Handler {
        val events = ArrayList<String>()
        val clears = ArrayList<Bridge.ClearItem>()
        var lastMediaQuery: Bridge.MediaQuery? = null
        var lastFilesQuery: Bridge.FilesQuery? = null
        var lastKeyboard: Boolean? = null
        var lastLocus: String? = "unset"
        var lastFile: Triple<String, String?, String?>? = null
        var lastOpen: Pair<String, String?>? = null
        val cameraActions = ArrayList<String>()

        override fun onHello(channel: BridgeChannel) {
            events.add("hello")
            channel.send(JSONObject().put("t", "info"))
        }
        override fun onArrivedDone(upTo: Long) { events.add("arrived.done:$upTo") }
        override fun onPageTiming(kind: String, ms: Long, source: String?) { events.add("timing:$kind:$ms:$source") }
        override fun onProbe(ms: Long, at: Long, origin: Long) { events.add("probe:$ms:$at:$origin") }
        override fun onCall(m: JSONObject) { events.add("call:${m.optString("state")}") }
        override fun onMedia(m: JSONObject) { events.add("media:${m.optString("state")}") }
        override fun onAudioGet(channel: BridgeChannel) {
            events.add("audio.get")
            channel.send(JSONObject().put("t", "audio"))
        }
        override fun onAudioSet(id: Int, channel: BridgeChannel) {
            events.add("audio.set:$id")
            channel.send(JSONObject().put("t", "audio").put("id", id))
        }
        override fun onPushRegister(vapid: String) { events.add("push.register:$vapid") }
        override fun onPushUnregister() { events.add("push.unregister") }
        override fun onPushStatus(channel: BridgeChannel) { events.add("push.status") }
        override fun onTheme(bg: String) { events.add("theme:$bg") }
        override fun onHubChange() { events.add("hub.change") }
        override fun onOpen(what: String, pkg: String?) { lastOpen = what to pkg; events.add("open:$what") }
        override fun onUploadPick(accountId: String, mode: String) { events.add("upload.pick:$accountId:$mode") }
        override fun onUploadPause() { events.add("upload.pause") }
        override fun onUploadResume() { events.add("upload.resume") }
        override fun onUploadForget() { events.add("upload.forget") }
        override fun onUploadStatus(channel: BridgeChannel) { events.add("upload.status") }
        override fun onDeviceMedia(query: Bridge.MediaQuery, channel: BridgeChannel) { lastMediaQuery = query; events.add("device.media") }
        override fun onDeviceFiles(query: Bridge.FilesQuery, channel: BridgeChannel) { lastFilesQuery = query; events.add("device.files") }
        override fun onDeviceMediaAccess() { events.add("device.mediaAccess") }
        override fun onDeviceFilesAccess() { events.add("device.filesAccess") }
        override fun onKeyboard(page: Boolean) { lastKeyboard = page; events.add("keyboard:$page") }
        override fun onFile(url: String, name: String?, mime: String?) { lastFile = Triple(url, name, mime); events.add("file") }
        override fun onClearNotification(tag: String, upTo: Long?) { clears.add(Bridge.ClearItem(tag, upTo)) }
        override fun onLocus(conversationId: String?) { lastLocus = conversationId; events.add("locus") }
        override fun onCamera(action: String, m: JSONObject) { cameraActions.add(action) }
    }

    @Test
    fun acceptOriginAndParseMessage_gateFrameOriginAndJsonValidity() {
        assertTrue(Bridge.acceptOrigin(true, "https", "chat.example.net", -1, "https", "chat.example.net", -1))
        assertTrue(Bridge.acceptOrigin(true, "https", "CHAT.EXAMPLE.NET", 443, "https", "chat.example.net", -1))
        assertTrue(Bridge.acceptOrigin(true, "https", "my_hub.lan", 8443, "https", "MY_HUB.LAN", 8443))
        assertFalse(Bridge.acceptOrigin(false, "https", "chat.example.net", -1, "https", "chat.example.net", -1))
        assertFalse(Bridge.acceptOrigin(true, "https", "evil.example.net", -1, "https", "chat.example.net", -1))
        assertFalse(Bridge.acceptOrigin(true, "http", "chat.example.net", -1, "https", "chat.example.net", -1))
        assertFalse(Bridge.acceptOrigin(true, "https", "chat.example.net", 8443, "https", "chat.example.net", -1))
        assertFalse(Bridge.acceptOrigin(true, null, "chat.example.net", -1, "https", "chat.example.net", -1))
        assertFalse(Bridge.acceptOrigin(true, "https", null, -1, "https", "chat.example.net", -1))

        assertNull(Bridge.parseMessage(null))
        assertNull(Bridge.parseMessage(""))
        assertNull(Bridge.parseMessage("{not-json"))
        assertNull(Bridge.parseMessage("[1,2,3]"))
        val ok = Bridge.parseMessage("""{"t":"hello"}""")
        assertNotNull(ok)
        assertEquals("hello", ok!!.getString("t"))
    }

    @Test
    fun channel_queuesUntilHelloDropsLiveAndFlushesAfterHandshakeMessages() {
        val channel = BridgeChannel()
        val posted = ArrayList<String>()
        val handler = RecordingHandler()

        assertFalse(channel.connected)
        // Before hello: send() queues, sendLive() drops.
        channel.send(JSONObject().put("t", "queued").put("n", 1))
        channel.sendLive(JSONObject().put("t", "keyboard").put("height", 320))
        channel.send(JSONObject().put("t", "queued").put("n", 2))
        assertTrue(posted.isEmpty())

        assertTrue(Bridge.dispatch(JSONObject().put("t", "hello"), channel, { channel.attach(posted::add) }, handler, sdkInt = 34))
        assertTrue(channel.connected)
        // Info emitted inside hello precedes pre-hello queued messages in exact FIFO order.
        val types = posted.map { JSONObject(it).getString("t") }
        assertEquals(listOf("info", "queued", "queued"), types)
        assertEquals(1, JSONObject(posted[1]).getInt("n"))
        assertEquals(2, JSONObject(posted[2]).getInt("n"))

        // After hello: sendLive() delivers immediately and queue is empty.
        channel.sendLive(JSONObject().put("t", "keyboard").put("height", 280))
        assertEquals(4, posted.size)
        assertEquals("keyboard", JSONObject(posted[3]).getString("t"))
    }

    @Test
    fun dispatch_routesQueriesClampsLimitsAndValidatesClearItems() {
        val channel = BridgeChannel()
        val posted = ArrayList<String>()
        channel.attach(posted::add)
        val handler = RecordingHandler()

        assertTrue(Bridge.dispatch(JSONObject("""{"t":"device.media","rid":"r1","album":"","before":"cur_1","limit":999}"""), channel, {}, handler, sdkInt = 34))
        assertEquals(Bridge.MediaQuery("r1", null, "cur_1", 300), handler.lastMediaQuery)

        assertTrue(Bridge.dispatch(JSONObject("""{"t":"device.media","rid":2,"album":"Camera","limit":0}"""), channel, {}, handler, sdkInt = 34))
        assertEquals(Bridge.MediaQuery(2, "Camera", null, 1), handler.lastMediaQuery)

        assertTrue(Bridge.dispatch(JSONObject("""{"t":"device.media","rid":3}"""), channel, {}, handler, sdkInt = 34))
        assertEquals(60, handler.lastMediaQuery!!.limit)

        assertTrue(Bridge.dispatch(JSONObject("""{"t":"device.files","rid":"f1","path":"DCIM","q":"","recent":true}"""), channel, {}, handler, sdkInt = 34))
        assertEquals(Bridge.FilesQuery("f1", "DCIM", null, true), handler.lastFilesQuery)

        // notifications.clear skips non-objects and empty tags, and only accepts numeric upTo values.
        val clearMsg = JSONObject().put("t", "notifications.clear").put(
            "items",
            JSONArray()
                .put(JSONObject().put("tag", "cnv_1").put("upTo", 1_700_000_000_000L))
                .put(JSONObject().put("tag", "cnv_2").put("upTo", "not-a-number"))
                .put(JSONObject().put("tag", "cnv_3"))
                .put(JSONObject().put("tag", ""))
                .put("stray-string"),
        )
        assertTrue(Bridge.dispatch(clearMsg, channel, {}, handler, sdkInt = 34))
        assertEquals(
            listOf(
                Bridge.ClearItem("cnv_1", 1_700_000_000_000L),
                Bridge.ClearItem("cnv_2", null),
                Bridge.ClearItem("cnv_3", null),
            ),
            handler.clears,
        )
    }

    @Test
    fun dispatch_handlesSdkGatedKeyboardControlsCameraAndUnknownTypes() {
        val channel = BridgeChannel()
        val posted = ArrayList<String>()
        channel.attach(posted::add)
        val handler = RecordingHandler()

        assertTrue(Bridge.dispatch(JSONObject("""{"t":"keyboard","page":true}"""), channel, {}, handler, sdkInt = 29))
        assertEquals(false, handler.lastKeyboard)
        assertTrue(Bridge.dispatch(JSONObject("""{"t":"keyboard","page":true}"""), channel, {}, handler, sdkInt = 30))
        assertEquals(true, handler.lastKeyboard)

        assertFalse("keyboard" in Bridge.opensForSdk(29))
        assertTrue("keyboard" in Bridge.opensForSdk(30))

        assertTrue(Bridge.dispatch(JSONObject("""{"t":"open","what":"app","pkg":""}"""), channel, {}, handler, sdkInt = 34))
        assertEquals("app" to null, handler.lastOpen)

        assertTrue(Bridge.dispatch(JSONObject("""{"t":"file","url":"/media/1","name":"","mime":"image/png"}"""), channel, {}, handler, sdkInt = 34))
        assertEquals(Triple("/media/1", null, "image/png"), handler.lastFile)

        assertTrue(Bridge.dispatch(JSONObject("""{"t":"locus","conversationId":""}"""), channel, {}, handler, sdkInt = 34))
        assertNull(handler.lastLocus)
        assertTrue(Bridge.dispatch(JSONObject("""{"t":"locus","conversationId":"cnv_9"}"""), channel, {}, handler, sdkInt = 34))
        assertEquals("cnv_9", handler.lastLocus)

        assertTrue(Bridge.dispatch(JSONObject("""{"t":"audio.set","id":7}"""), channel, {}, handler, sdkInt = 34))
        assertEquals("audio.set:7", handler.events.last())
        assertEquals(7, JSONObject(posted.last()).getInt("id"))

        assertTrue(Bridge.dispatch(JSONObject("""{"t":"camera.open"}"""), channel, {}, handler, sdkInt = 34))
        assertTrue(Bridge.dispatch(JSONObject("""{"t":"camera.shoot"}"""), channel, {}, handler, sdkInt = 34))
        assertTrue(Bridge.dispatch(JSONObject("""{"t":"camera.close"}"""), channel, {}, handler, sdkInt = 34))
        assertEquals(listOf("camera.open", "camera.shoot", "camera.close"), handler.cameraActions)

        assertFalse(Bridge.dispatch(JSONObject("""{"t":"unknown.op"}"""), channel, {}, handler, sdkInt = 34))
        assertFalse(Bridge.dispatch(JSONObject("{}"), channel, {}, handler, sdkInt = 34))
    }
}
