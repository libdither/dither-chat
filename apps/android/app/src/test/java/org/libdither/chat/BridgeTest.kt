package org.libdither.chat

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

class BridgeTest {
    @Test
    fun generatedCodecRetainsOpaqueIdsAndRejectsUnknownCommands() {
        for (cmd in BridgeCommand.entries) {
            val input = JSONObject().put("t", cmd.tag).put("rid", "old")
            val parsed = BridgeContract.parse(input.toString())!!
            assertEquals(cmd, BridgeCommand.decode(parsed))
            val reply = cmd.reply ?: continue
            val result = BridgeContract.withRid(reply.message(), BridgeContract.rid(parsed))
            assertEquals(reply.tag, result.getString("t"))
            assertEquals("old", result.getString("rid"))
        }
        assertNull(BridgeCommand.decode(JSONObject().put("t", "future")))
        assertFalse(BridgeContract.withRid(BridgeEvent.AUDIO.message(), JSONObject.NULL).has("rid"))
    }

    private class RecordingHandler : Bridge.Handler {
        val events = ArrayList<String>()
        val clears = ArrayList<Bridge.ClearItem>()
        var lastMediaQuery: Bridge.MediaQuery? = null
        var lastFilesQuery: Bridge.FilesQuery? = null
        var lastKeyboard: Boolean? = null
        var lastLocus: String? = "unset"
        var lastFile: Triple<String, String?, String?>? = null
        var lastOpen: Pair<String, String?>? = null
        var lastPushRegister: Pair<String, Any?>? = null
        var lastCrashDoneIds: List<String>? = null
        var lastHelloCrashAck: Boolean? = null
        var crashFile: File? = null
        val cameraActions = ArrayList<String>()

        override fun onHello(channel: BridgeChannel, crashAck: Boolean, shares: Boolean) {
            if (shares) events.add("shares")
            lastHelloCrashAck = crashAck
            events.add("hello:$crashAck")
            channel.send(JSONObject().put("t", "info"))
            crashFile?.let { file ->
                val list = Crashes.pending(file, crashAck)
                if (list.length() > 0) channel.send(JSONObject().put("t", "crashes").put("list", list))
            }
        }
        override fun onArrivedDone(upTo: Long) { events.add("arrived.done:$upTo") }
        override fun onCrashesList(rid: Any?, channel: BridgeChannel) {
            events.add("crashes.list:$rid")
            channel.send(BridgeContract.withRid(JSONObject().put("t", "crashes").put("list", JSONArray()), rid))
        }
        override fun onCrashesDone(ids: List<String>, rid: Any?, channel: BridgeChannel) {
            lastCrashDoneIds = ids
            events.add("crashes.done:${ids.joinToString(",")}:$rid")
            if (rid != null) channel.send(BridgeContract.withRid(JSONObject().put("t", "crashes.done").put("ok", true).put("removed", ids.size), rid))
        }
        override fun onPageTiming(kind: String, ms: Long, source: String?) { events.add("timing:$kind:$ms:$source") }
        override fun onProbe(ms: Long, at: Long, origin: Long) { events.add("probe:$ms:$at:$origin") }
        override fun onCall(m: JSONObject) { events.add("call:${m.optString("state")}") }
        override fun onMedia(m: JSONObject) { events.add("media:${m.optString("state")}") }
        override fun onAudioGet(rid: Any?, channel: BridgeChannel) {
            events.add("audio.get:$rid")
            channel.send(BridgeContract.withRid(JSONObject().put("t", "audio"), rid))
        }
        override fun onAudioSet(id: Int, rid: Any?, channel: BridgeChannel) {
            events.add("audio.set:$id:$rid")
            channel.send(BridgeContract.withRid(JSONObject().put("t", "audio").put("id", id), rid))
        }
        override fun onPushRegister(vapid: String, rid: Any?) {
            lastPushRegister = vapid to rid
            events.add("push.register:$vapid:$rid")
        }
        override fun onPushUnregister() { events.add("push.unregister") }
        override fun onPushStatus(rid: Any?, channel: BridgeChannel) {
            events.add("push.status:$rid")
            channel.send(BridgeContract.withRid(JSONObject().put("t", "push"), rid))
        }
        override fun onTheme(bg: String) { events.add("theme:$bg") }
        override fun onLinks(kinds: Set<String>) { events.add("links:$kinds") }
        override fun onLinkDone(id: Int, handled: Boolean): Boolean {
            events.add("link:$id:$handled")
            return handled && id == 7
        }
        override fun onHubChange() { events.add("hub.change") }
        override fun onOpen(what: String, pkg: String?) { lastOpen = what to pkg; events.add("open:$what") }
        override fun onUploadPick(accountId: String, mode: String) { events.add("upload.pick:$accountId:$mode") }
        override fun onUploadPause() { events.add("upload.pause") }
        override fun onUploadResume() { events.add("upload.resume") }
        override fun onUploadForget() { events.add("upload.forget") }
        override fun onUploadStatus(rid: Any?, channel: BridgeChannel) {
            events.add("upload.status:$rid")
            channel.send(BridgeContract.withRid(JSONObject().put("t", "upload"), rid))
        }
        override fun onDeviceMedia(query: Bridge.MediaQuery, channel: BridgeChannel) { lastMediaQuery = query; events.add("device.media") }
        override fun onDeviceFiles(query: Bridge.FilesQuery, channel: BridgeChannel) { lastFilesQuery = query; events.add("device.files") }
        override fun onDeviceMediaAccess() { events.add("device.mediaAccess") }
        override fun onShareTargets(items: JSONArray) { events.add("share.targets:${items.length()}") }
        override fun onShareDone(id: Int) { events.add("share.done:$id") }
        override fun onDeviceFilesAccess() { events.add("device.filesAccess") }
        override fun onKeyboard(page: Boolean) { lastKeyboard = page; events.add("keyboard:$page") }
        override fun onFile(url: String, name: String?, mime: String?) { lastFile = Triple(url, name, mime); events.add("file") }
        override fun onClearNotification(tag: String, upTo: Long?) { clears.add(Bridge.ClearItem(tag, upTo)) }
        override fun onNotificationsList(rid: Any?, channel: BridgeChannel) {
            events.add("notifications.list:$rid")
            channel.send(BridgeContract.withRid(JSONObject().put("t", "notifications").put("items", JSONArray()), rid))
        }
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

        assertNull(BridgeContract.parse(null))
        assertNull(BridgeContract.parse(""))
        assertNull(BridgeContract.parse("{not-json"))
        assertNull(BridgeContract.parse("[1,2,3]"))
        val ok = BridgeContract.parse("""{"t":"hello"}""")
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
    fun dispatch_acceptsSharesOnlyWhenAdvertisedAndAcknowledgesById() {
        val channel = BridgeChannel()
        val h = RecordingHandler()
        Bridge.dispatch(JSONObject("""{"t":"hello"}"""), channel, {}, h, 34)
        assertEquals(listOf("hello:false"), h.events)
        h.events.clear()
        Bridge.dispatch(JSONObject("""{"t":"hello","shares":true}"""), channel, {}, h, 34)
        assertTrue("share.targets" in Bridge.opensForSdk(29))
        Bridge.dispatch(JSONObject("""{"t":"share.targets","items":[{},{}]}"""), channel, {}, h, 29)
        Bridge.dispatch(JSONObject("""{"t":"share.done","id":7}"""), channel, {}, h, 34)
        assertEquals(listOf("shares", "hello:false", "share.targets:2", "share.done:7"), h.events)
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
    fun linkHandlersAndTapReplies() {
        val handler = RecordingHandler()
        val channel = BridgeChannel()
        val posted = ArrayList<String>()
        channel.attach(posted::add)
        assertTrue("links" in Bridge.opensForSdk(29))
        assertFalse("linkSettings" in Bridge.opensForSdk(30))
        assertTrue("linkSettings" in Bridge.opensForSdk(31))
        assertTrue(Bridge.dispatch(JSONObject("""{"t":"links.set","kinds":["Matrix","Matrix"]}"""), channel, {}, handler, 34))
        assertTrue(Bridge.dispatch(JSONObject("""{"t":"links.set","kinds":[]}"""), channel, {}, handler, 34))
        for (id in listOf(6, 7)) {
            val m = JSONObject("""{"t":"link.done","rid":42,"id":$id,"handled":true}""")
            assertTrue(Bridge.dispatch(m, channel, {}, handler, 34))
        }
        assertEquals(listOf("links:[Matrix]", "links:[]", "link:6:true", "link:7:true"), handler.events)
        assertEquals(listOf(false, true), posted.map { JSONObject(it).getBoolean("accepted") })
        assertEquals(listOf(42, 42), posted.map { JSONObject(it).getInt("rid") })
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
        assertEquals("audio.set:7:null", handler.events.last())
        assertEquals(7, JSONObject(posted.last()).getInt("id"))
        assertFalse(JSONObject(posted.last()).has("rid"))

        assertTrue(Bridge.dispatch(JSONObject("""{"t":"camera.open"}"""), channel, {}, handler, sdkInt = 34))
        assertTrue(Bridge.dispatch(JSONObject("""{"t":"camera.shoot"}"""), channel, {}, handler, sdkInt = 34))
        assertTrue(Bridge.dispatch(JSONObject("""{"t":"camera.close"}"""), channel, {}, handler, sdkInt = 34))
        assertEquals(listOf("camera.open", "camera.shoot", "camera.close"), handler.cameraActions)

        assertFalse(Bridge.dispatch(JSONObject("""{"t":"unknown.op"}"""), channel, {}, handler, sdkInt = 34))
        assertFalse(Bridge.dispatch(JSONObject("{}"), channel, {}, handler, sdkInt = 34))
    }

    @Test
    fun dispatch_correlatesRidAcrossRpcCommandsAndCrashesProtocol() {
        val channel = BridgeChannel()
        val posted = ArrayList<String>()
        channel.attach(posted::add)
        val handler = RecordingHandler()

        assertTrue("crashes.done" in Bridge.opensForSdk(29))
        assertTrue("crashes.done" in Bridge.opensForSdk(34))
        assertTrue("notifications.list" in Bridge.opensForSdk(29))

        assertTrue(Bridge.dispatch(JSONObject("""{"t":"notifications.list","rid":10}"""), channel, {}, handler, sdkInt = 34))
        assertEquals(10, JSONObject(posted.last()).getInt("rid"))
        assertEquals("notifications", JSONObject(posted.last()).getString("t"))

        assertTrue(Bridge.dispatch(JSONObject("""{"t":"audio.get","rid":11}"""), channel, {}, handler, sdkInt = 34))
        assertEquals(11, JSONObject(posted.last()).getInt("rid"))
        assertEquals("audio", JSONObject(posted.last()).getString("t"))

        assertTrue(Bridge.dispatch(JSONObject("""{"t":"audio.set","id":3,"rid":12}"""), channel, {}, handler, sdkInt = 34))
        assertEquals(12, JSONObject(posted.last()).getInt("rid"))
        assertEquals(3, JSONObject(posted.last()).getInt("id"))

        assertTrue(Bridge.dispatch(JSONObject("""{"t":"push.status","rid":13}"""), channel, {}, handler, sdkInt = 34))
        assertEquals(13, JSONObject(posted.last()).getInt("rid"))
        assertEquals("push", JSONObject(posted.last()).getString("t"))

        assertTrue(Bridge.dispatch(JSONObject("""{"t":"upload.status","rid":14}"""), channel, {}, handler, sdkInt = 34))
        assertEquals(14, JSONObject(posted.last()).getInt("rid"))
        assertEquals("upload", JSONObject(posted.last()).getString("t"))

        assertTrue(Bridge.dispatch(JSONObject("""{"t":"push.register","vapid":"key_abc","rid":15}"""), channel, {}, handler, sdkInt = 34))
        assertEquals("key_abc" to 15, handler.lastPushRegister)

        // Both crashes.list and legacy alias crashes.take echo rid cleanly.
        assertTrue(Bridge.dispatch(JSONObject("""{"t":"crashes.list","rid":16}"""), channel, {}, handler, sdkInt = 34))
        assertEquals(16, JSONObject(posted.last()).getInt("rid"))
        assertEquals("crashes", JSONObject(posted.last()).getString("t"))

        assertTrue(Bridge.dispatch(JSONObject("""{"t":"crashes.take","rid":17}"""), channel, {}, handler, sdkInt = 34))
        assertEquals(17, JSONObject(posted.last()).getInt("rid"))

        // crashes.done parses non-empty IDs and replies with rid when requested.
        assertTrue(Bridge.dispatch(JSONObject("""{"t":"crashes.done","ids":["cr_1","","cr_2"],"rid":18}"""), channel, {}, handler, sdkInt = 34))
        assertEquals(listOf("cr_1", "cr_2"), handler.lastCrashDoneIds)
        val doneReply = JSONObject(posted.last())
        assertEquals("crashes.done", doneReply.getString("t"))
        assertEquals(18, doneReply.getInt("rid"))
        assertTrue(doneReply.getBoolean("ok"))
        assertEquals(2, doneReply.getInt("removed"))

        // Overlapping push.register calls queue every rid and build distinct correlated replies without losing the first.
        Push.takePendingRegisterRids() // ensure clean state
        Push.addPendingRegisterRid(99)
        Push.addPendingRegisterRid(100)
        Push.addPendingRegisterRid(null)
        val pending = Push.takePendingRegisterRids()
        assertEquals(listOf<Any>(99, 100), pending)
        assertEquals(emptyList<Any>(), Push.takePendingRegisterRids())

        val replies = Push.buildRegisterReplies(pending) { Push.statusJson("https://push.example/1", "pk", "ak") }
        assertEquals(2, replies.size)
        assertEquals(99, replies[0].getInt("rid"))
        assertEquals(100, replies[1].getInt("rid"))
        assertEquals("https://push.example/1", replies[0].getString("endpoint"))
        assertEquals("https://push.example/1", replies[1].getString("endpoint"))

        val broadcast = Push.buildRegisterReplies(emptyList()) { Push.statusJson(null, null, null) }
        assertEquals(1, broadcast.size)
        assertFalse(broadcast[0].has("rid"))
    }

    @Test
    fun hello_negotiatesTwoPhaseCrashAckAndFallsBackToDestructiveTakeForLegacyPages() {
        val dir = Files.createTempDirectory("dither-hello-crashes-test").toFile()
        val file = File(dir, "crashes.json")
        try {
            // Case 1: New web page advertises crashAck: 1 -> non-destructive list() keeps crashes on disk until crashes.done.
            val id1 = Crashes.add(file, JSONObject().put("where", "/android/new").put("name", "E1").put("message", "m1"), sdkInt = 34)
            assertNotNull(id1)
            val ch1 = BridgeChannel()
            val posted1 = ArrayList<String>()
            val h1 = RecordingHandler().also { it.crashFile = file }

            assertTrue(Bridge.dispatch(JSONObject("""{"t":"hello","crashAck":1}"""), ch1, { ch1.attach(posted1::add) }, h1, sdkInt = 34))
            assertEquals(true, h1.lastHelloCrashAck)
            val crashesMsg1 = posted1.map(::JSONObject).first { it.getString("t") == "crashes" }
            assertEquals(1, crashesMsg1.getJSONArray("list").length())
            assertEquals(id1, crashesMsg1.getJSONArray("list").getJSONObject(0).getString("id"))
            // Still persisted until acknowledged.
            assertTrue(file.isFile)
            assertEquals(1, Crashes.list(file).length())
            assertEquals(1, Crashes.done(file, listOf(id1!!)))
            assertFalse(file.exists())

            // Case 2: Legacy web page omits crashAck -> destructive take() clears crashes.json immediately so they don't loop forever.
            val id2 = Crashes.add(file, JSONObject().put("where", "/android/legacy").put("name", "E2").put("message", "m2"), sdkInt = 34)
            assertNotNull(id2)
            val ch2 = BridgeChannel()
            val posted2 = ArrayList<String>()
            val h2 = RecordingHandler().also { it.crashFile = file }

            assertTrue(Bridge.dispatch(JSONObject("""{"t":"hello"}"""), ch2, { ch2.attach(posted2::add) }, h2, sdkInt = 34))
            assertEquals(false, h2.lastHelloCrashAck)
            val crashesMsg2 = posted2.map(::JSONObject).first { it.getString("t") == "crashes" }
            assertEquals(1, crashesMsg2.getJSONArray("list").length())
            assertEquals(id2, crashesMsg2.getJSONArray("list").getJSONObject(0).getString("id"))
            // File was removed destructively: a second legacy hello receives no duplicate crashes.
            assertFalse(file.exists())

            val posted3 = ArrayList<String>()
            assertTrue(Bridge.dispatch(JSONObject("""{"t":"hello"}"""), ch2, { ch2.attach(posted3::add) }, h2, sdkInt = 34))
            assertFalse(posted3.map(::JSONObject).any { it.getString("t") == "crashes" })

            // Explicit crashAck: 0 also uses the legacy path.
            assertFalse(Bridge.parseCrashAck(JSONObject("""{"t":"hello","crashAck":0}""")))
            assertTrue(Bridge.parseCrashAck(JSONObject("""{"t":"hello","crashAck":1}""")))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun crashes_twoPhaseListAndDoneNeverDropsUnacknowledgedLogs() {
        val dir = Files.createTempDirectory("dither-crashes-test").toFile()
        val file = File(dir, "crashes.json")
        try {
            val id1 = Crashes.add(file, JSONObject().put("where", "/android/a").put("name", "E1").put("message", "boom 1"), sdkInt = 34)
            val id2 = Crashes.add(file, JSONObject().put("where", "/android/b").put("name", "E2").put("message", "boom 2"), sdkInt = 34)
            assertNotNull(id1)
            assertNotNull(id2)
            assertTrue(file.isFile)

            // Phase 1: list is non-destructive; repeated reads still return both entries with identical IDs.
            val firstRead = Crashes.list(file)
            assertEquals(2, firstRead.length())
            assertEquals(id1, firstRead.getJSONObject(0).getString("id"))
            assertEquals(id2, firstRead.getJSONObject(1).getString("id"))
            val secondRead = Crashes.list(file)
            assertEquals(2, secondRead.length())

            // Partial ack (e.g. second upload failed mid-batch): only acknowledged id1 is removed; id2 persists!
            assertEquals(1, Crashes.done(file, listOf(id1!!)))
            assertTrue(file.isFile)
            val remaining = Crashes.list(file)
            assertEquals(1, remaining.length())
            assertEquals(id2, remaining.getJSONObject(0).getString("id"))

            // Duplicate ack of already-removed ID is a safe no-op.
            assertEquals(0, Crashes.done(file, listOf(id1)))
            assertEquals(1, Crashes.list(file).length())

            // Final ack deletes the persisted file cleanly (leaving no temp files behind).
            assertEquals(1, Crashes.done(file, listOf(id2!!)))
            assertFalse(file.exists())
            assertEquals(0, Crashes.list(file).length())
            assertEquals(emptyList<String>(), dir.listFiles()!!.map { it.name })

            // Legacy crash file written without IDs gets stable IDs backfilled on list() so crashes.done works.
            file.writeText("""[{"where":"/android/legacy","name":"Old","message":"old crash"}]""")
            val legacy = Crashes.list(file)
            assertEquals(1, legacy.length())
            val legacyId = legacy.getJSONObject(0).getString("id")
            assertTrue(legacyId.isNotEmpty())
            assertEquals(legacyId, Crashes.list(file).getJSONObject(0).getString("id"))
            assertEquals(1, Crashes.done(file, listOf(legacyId)))
            assertFalse(file.exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun sendResumed_postsResumeImmediatelyBeforeAsyncInfoCompletes() {
        val channel = BridgeChannel()
        val posted = ArrayList<String>()
        channel.attach(posted::add)

        val bgTasks = ArrayDeque<Runnable>()
        val uiTasks = ArrayDeque<() -> Unit>()
        var infoBuilt = false

        Bridge.sendResumed(
            channel = channel,
            executor = { r -> bgTasks.addLast(r) },
            buildInfo = {
                infoBuilt = true
                JSONObject().put("t", "info").put("version", "1.0")
            },
            postToUi = { block -> uiTasks.addLast(block) },
        )

        // resume is sent synchronously before info() even runs on the background executor.
        assertEquals(listOf("resume"), posted.map { JSONObject(it).getString("t") })
        assertFalse(infoBuilt)
        assertEquals(1, bgTasks.size)

        // Running the background task computes info() and schedules UI delivery.
        bgTasks.removeFirst().run()
        assertTrue(infoBuilt)
        assertEquals(1, posted.size)
        assertEquals(1, uiTasks.size)

        uiTasks.removeFirst().invoke()
        assertEquals(listOf("resume", "info"), posted.map { JSONObject(it).getString("t") })

        // When disconnected, sendResumed is a no-op and never schedules background IPCs.
        val offline = BridgeChannel()
        Bridge.sendResumed(
            channel = offline,
            executor = { r -> bgTasks.addLast(r) },
            buildInfo = { error("must not build info while disconnected") },
            postToUi = { error("must not post while disconnected") },
        )
        assertTrue(bgTasks.isEmpty())
    }
}
