package org.libdither.chat

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.nio.file.Files

/** What a push's payload means before anything is drawn (docs/android.md, "Notifications"): its tier, marks and chat. */
class NotificationsTest {
    @Test
    fun aClearDoesNotSuppressLaterRevisionsAtTheSameTimeEvenAfterRestart() {
        val history = NotificationRender.ReadHistory(Notifications.encodeCleared(mapOf("legacy" to 10L)))
        assertTrue(history.record("mail", 10L, 2L))
        assertTrue(history.record("notice", 10L, 4L))
        val restored = NotificationRender.ReadHistory(history.encode())
        assertEquals(10L, restored.through("legacy", 5L))
        assertEquals(10L, restored.through("mail", 0L))
        assertEquals(10L, restored.through("mail", 2L))
        assertNull(restored.through("mail", 3L))
        assertNull(restored.through("notice", 5L))
        assertFalse(restored.record("notice", 10L, 3L))
        assertTrue(NotificationRender.newerThanClear(5L, 4L))
        assertFalse(NotificationRender.newerThanClear(5L, 0L))
        assertFalse(NotificationRender.newerThanClear(4L, 4L))
    }

    @Test
    fun aRetriedSoundKeepsItsIdentityAcrossPreviewChangesAndRestarts() {
        val posted = Notifications.PostedTimes(5000L)
        posted.record("room", 10L, 0L, true, 7L)
        assertFalse(posted.sound("room", true, 7L, emptyList(), 1L, 0L).alert)
        assertTrue(posted.sound("room", true, 8L, emptyList(), 1L, 0L).alert)
        val active = listOf(Notifications.Display(20L, false, 7L))
        assertEquals(7L, posted.sound("room", false, 0L, active, 6000L, 0L).revision)
        val payload = JSONObject().put("revision", 8).put("soundRevision", 7)
        assertEquals(7L, Notifications.soundRevision(payload))
        assertEquals(0L, Notifications.soundRevision(payload.put("alert", false)))
    }

    @Test
    fun aDismissedSoundCannotRingAgainAfterRestartButANewerPreviewStillPosts() {
        val history = linkedMapOf<String, Long>()
        Notifications.recordCleared(history, "room", 7L)
        val restored = Notifications.decodeCleared(Notifications.encodeCleared(history))
        val posted = Notifications.PostedTimes(5000L)
        val retry = posted.sound("room", true, 7L, emptyList(), 6000L, restored.getValue("room"))
        assertEquals(Notifications.Sound(false, 7L), retry)
        val active = listOf(Notifications.Display(10L, true, 7L))
        assertFalse(posted.newer("room", 11L, active, 6000L, retry.alert))
        assertTrue(posted.sound("room", true, 8L, active, 6000L, 7L).alert)
        assertEquals(7L, posted.sound("room", false, 0L, emptyList(), 6000L, 7L).revision)
    }

    @Test
    fun delayedPicturesCannotReplaceANewerRow() {
        val posted = Notifications.PostedTimes(5000L)
        val active = listOf(Notifications.Display(20L, alert = false))
        assertTrue(posted.newer("room", 10L, active, 0L))
        assertFalse(posted.newer("room", 20L, active, 0L))
        assertFalse(posted.newer("room", null, active, 0L))
        posted.record("room", 30L, 10L)
        assertTrue(posted.newer("room", 20L, emptyList(), 11L))
        assertFalse(posted.newer("other", 20L, emptyList(), 11L))
        assertFalse(posted.newer("room", 40L, active, 11L))
        // Clearing a notification forgets its pending timestamp immediately.
        posted.record("room", null, 0L)
        assertFalse(posted.newer("room", 20L, emptyList(), 11L))
        posted.record("room", 30L, 10L)
        assertFalse(posted.newer("room", 20L, emptyList(), 5010L))
    }

    @Test
    fun droppedPostsNeverBuildOrUpdatePendingIntents() {
        val posted = Notifications.PostedTimes(5000L)
        val actions = mutableListOf<String>()
        fun attempt(ts: Long, alert: Boolean, target: String, cleared: Boolean = false) =
            NotificationRender.postIfCurrent(
                cleared = { cleared },
                stale = { posted.newer("room", ts, emptyList(), 1L, alert) },
            ) {
                actions.add(target)
                posted.record("room", ts, 1L, alert)
            }
        assertEquals(NotificationRender.PostResult.SHOWN, attempt(20L, false, "later"))
        assertEquals(NotificationRender.PostResult.SHOWN, attempt(20L, true, "trigger"))
        assertEquals(NotificationRender.PostResult.DROPPED, attempt(20L, false, "later"))
        assertEquals(NotificationRender.PostResult.DROPPED, attempt(10L, true, "older"))
        assertEquals(NotificationRender.PostResult.SUPPRESSED, attempt(30L, true, "read", cleared = true))
        assertEquals(listOf("later", "trigger"), actions)
        val active = listOf(Notifications.Display(20L, alert = true))
        assertTrue(posted.newer("room", 20L, active, 6000L, alert = false))
        assertFalse(posted.newer("room", 20L, active, 6000L, alert = true))
        assertFalse(posted.newer("room", 21L, active, 6000L, alert = false))
    }

    @Test
    fun inlineReplyAcknowledgesTheNewestLineWhileMarksStayOnTheTrigger() {
        val payload = JSONObject().put("messageId", "trigger")
        assertEquals("trigger", Notifications.seenMessageId(payload))
        payload.put("seenMessageId", "later")
        assertEquals("later", Notifications.seenMessageId(payload))
        assertEquals("trigger", Notifications.marksOf(payload, "push")?.messageId)
    }

    @Test
    fun theTappedMessageIsIndependentOfActivityLogging() {
        assertEquals("/inbox/c/cnv_1?n=n1&nm=msg_1", Notifications.chatHash("cnv_1", "n1", "msg_1"))
        assertEquals("/inbox/c/cnv_1?nm=msg_2", Notifications.chatHash("cnv_1", null, "msg_2"))
        assertEquals("/inbox/c/cnv_1?n=n1", Notifications.chatHash("cnv_1", "n1", null))
        assertEquals("/inbox/c/mth_1?nm=mml_1", Notifications.chatHash("mth_1", null, "mml_1"))
        assertEquals("/inbox/c/cnv_1", Notifications.chatHash("cnv_1", null, "ntc_1"))
    }

    @Test
    fun onlyChatMessageTapsCanFetchContext() {
        for (nid in listOf("n1", null)) {
            assertEquals("msg_1-a", Notifications.tappedMessage(Notifications.chatHash("cnv_1", nid, "msg_1-a")))
            assertNull(Notifications.tappedMessage(Notifications.chatHash("cnv_1", nid, null)))
            assertNull(Notifications.tappedMessage(Notifications.chatHash("mth_1", nid, "mml_1")))
        }
        assertNull(Notifications.tappedMessage(null))
        assertNull(Notifications.tappedMessage("/other?nm=msg_1"))
        assertNull(Notifications.tappedMessage("/inbox/c/cnv_1?nm=msg_1/other"))
    }

    @Test
    fun theTierOfAPush() {
        assertEquals("push", Notifications.tierOf(JSONObject().put("tier", "push")))
        assertEquals("quiet", Notifications.tierOf(JSONObject().put("tier", "quiet")))
        assertEquals("digest", Notifications.tierOf(JSONObject().put("tier", "digest")))
        // A hub from before the tiers sends only `level`, which knows the first two.
        assertEquals("quiet", Notifications.tierOf(JSONObject().put("level", "quiet")))
        assertEquals("push", Notifications.tierOf(JSONObject().put("level", "alert")))
        assertEquals("push", Notifications.tierOf(JSONObject().put("tier", "something-new")))
        assertEquals("push", Notifications.tierOf(JSONObject()))
    }

    @Test
    fun theAnswersEachTierOffers() {
        val m = JSONObject().put("messageId", "msg_1")
        assertEquals(listOf(Notifications.Mark.QUIETER), Notifications.marksOf(m, "push")!!.offered)
        assertEquals(listOf(Notifications.Mark.QUIETER, Notifications.Mark.LOUDER), Notifications.marksOf(m, "quiet")!!.offered)
        assertEquals(listOf(Notifications.Mark.QUIETER, Notifications.Mark.LOUDER), Notifications.marksOf(m, "digest")!!.offered)
        // A notice keeps the marks from before the scale.
        val notice = JSONObject(m.toString()).put("noticeId", "ntc_1")
        assertEquals(listOf(Notifications.Mark.CALM), Notifications.marksOf(notice, "push")!!.offered)
        assertEquals(listOf(Notifications.Mark.LESS, Notifications.Mark.ALERT), Notifications.marksOf(notice, "digest")!!.offered)
        // Mail has no alert marks, and its marks go to mail's own route.
        val mail = Notifications.marksOf(JSONObject(m.toString()).put("mailThreadId", "t1"), "push")!!
        assertTrue(mail.mail)
        assertEquals(listOf(Notifications.Mark.LESS), mail.offered)
        // A push about no message (a request) has none.
        assertNull(Notifications.marksOf(JSONObject(), "push"))
    }

    @Test
    fun chatLevelsUseTheDeliveredAlertAndStepAllTheWayToInbox() {
        val m = JSONObject().put("messageId", "msg_1")
        fun level(tier: String) = Notifications.marksOf(m, tier)!!.level
        val sound = Notifications.Level.SOUND
        val regular = Notifications.Level.REGULAR
        val silent = Notifications.Level.SILENT
        assertEquals(sound, level("push"))
        m.put("alert", false)
        assertEquals(regular, level("push"))
        assertEquals(silent, level("quiet"))
        m.put("importance", 0.54)
        assertEquals(silent, level("quiet"))
        m.put("importance", 0.55)
        assertEquals(regular, level("quiet"))
        assertEquals(listOf(Notifications.Mark.QUIETER, Notifications.Mark.LOUDER), Notifications.marksOf(m, "quiet")!!.offered)
        assertNull(level("digest"))
        assertNull(sound.step(Notifications.Mark.LOUDER))
        assertEquals(regular, sound.step(Notifications.Mark.QUIETER))
        assertEquals(sound, regular.step(Notifications.Mark.LOUDER))
        assertEquals(silent, regular.step(Notifications.Mark.QUIETER))
        assertEquals(regular, silent.step(Notifications.Mark.LOUDER))
        assertEquals(Notifications.Level.INBOX, silent.step(Notifications.Mark.QUIETER))
        assertEquals("Quieter → Inbox", silent.marks("msg_1").label(Notifications.Mark.QUIETER))
        assertNull(Notifications.Level.INBOX.channel)
    }

    @Test
    fun whatEachMarkTellsTheHub() {
        assertEquals("""{"alert":true}""", Notifications.Mark.ALERT.body().toString())
        assertEquals("""{"alert":false}""", Notifications.Mark.CALM.body().toString())
        assertEquals("""{"less":true}""", Notifications.Mark.LESS.body().toString())
        assertEquals("/api/messages/msg_1/feedback", Notifications.Mark.LESS.path("msg_1", false))
        assertEquals("/api/mail/triage/mml_1/vote", Notifications.Mark.LESS.path("mml_1", true))
        // An answer goes to the scale's answers, saying where it came from.
        assertEquals("/api/loudness/answers", Notifications.Mark.COULD_WAIT.path("msg_1", false))
        val b = Notifications.Mark.COULD_WAIT.body("msg_1")
        assertEquals("msg_1", b.getString("messageId"))
        assertEquals("could_wait", b.getString("answer"))
        assertEquals("notification", b.getString("source"))
        assertEquals(Notifications.Mark.LESS, Notifications.Mark.of("less"))
        assertEquals(Notifications.Mark.WORTH, Notifications.Mark.of("worth"))
        assertNull(Notifications.Mark.of("nope"))
        assertFalse(Notifications.Mark.ALERT.closes)
        assertFalse(Notifications.Mark.LOUDER.closes)
        assertTrue(Notifications.Mark.QUIETER.closes)
    }

    private fun line(author: String, key: String, body: String, ts: Long) = JSONObject().put("author", author).put("key", key).put("body", body).put("ts", ts)

    @Test
    fun aGroupsLinesSayWhoWroteThem() {
        val d = JSONObject()
            .put("title", "Ada")
            .put("conv", JSONObject().put("shape", "group").put("title", "Climbing").put("icon", "/g.png"))
            .put("sender", JSONObject().put("key", "p_ada").put("name", "Ada").put("icon", "/ada.png"))
            .put("icons", JSONObject().put("p_bo", "/bo.png"))
            .put("lines", JSONArray().put(line("Bo", "p_bo", "first", 1)).put(line("Ada", "p_ada", "second", 2)))
        val chat = Notifications.Chat(d)
        assertTrue(chat.group)
        assertEquals("Climbing", chat.name)
        assertEquals(listOf("first", "second"), chat.lines.map { it.body })
        assertEquals("Ada: second", chat.text(chat.last))
        assertEquals(listOf("/g.png"), chat.icon())
        assertEquals("/bo.png", chat.iconOf("p_bo"))
        assertEquals("/ada.png", chat.iconOf("p_ada"))
        assertEquals(setOf("/bo.png", "/ada.png", "/g.png"), chat.pictures().toSet())
    }

    @Test
    fun aDirectChatIsThePerson() {
        val d = JSONObject()
            .put("title", "Bo")
            .put("conv", JSONObject().put("shape", "direct"))
            .put("sender", JSONObject().put("key", "p_bo").put("name", "Bo").put("icon", "/bo.png"))
            .put("lines", JSONArray().put(line("Bo", "p_bo", "hey", 1)))
        val chat = Notifications.Chat(d)
        assertFalse(chat.group)
        assertEquals("Bo", chat.name)
        assertEquals("hey", chat.text(chat.last))
        assertEquals(listOf("/bo.png", "/bo.png"), chat.icon())
    }

    @Test
    fun anOlderHubsOneMessageIsTitleAndBody() {
        // No `lines` and no `sender`: one line from the title, its picture the push's icon.
        val chat = Notifications.Chat(JSONObject().put("title", "Cy").put("body", "old style").put("icon", "/cy.png"))
        assertEquals(1, chat.lines.size)
        assertEquals("Cy", chat.last.author)
        assertEquals("old style", chat.last.body)
        assertEquals("/cy.png", chat.iconOf("Cy"))
        // An empty `lines` falls back the same way.
        assertEquals("x", Notifications.Chat(JSONObject().put("title", "Cy").put("body", "x").put("lines", JSONArray())).last.body)
    }

    @Test
    fun aLineWithoutAKeyIsItsAuthor() {
        val l = JSONObject().put("author", "Dee").put("body", "b").put("ts", 3)
        val chat = Notifications.Chat(JSONObject().put("lines", JSONArray().put(l)))
        assertEquals("Dee", chat.last.key)
        assertEquals("dither-chat", chat.name)
    }

    @Test
    fun aClearDropsOnlyWhatWasRead() {
        val ts = longArrayOf(100, 200, 300)
        // Read up to the second: the third, which came after the read, stays.
        assertEquals(listOf(2), Notifications.unreadAfter(ts, 200))
        // At its time counts as read.
        assertEquals(emptyList<Int>(), Notifications.unreadAfter(ts, 300))
        assertEquals(listOf(0, 1, 2), Notifications.unreadAfter(ts, 50))
        // Without upTo (a read here, an older hub) the whole notification goes.
        assertEquals(emptyList<Int>(), Notifications.unreadAfter(ts, null))
        assertEquals(emptyList<Int>(), Notifications.unreadAfter(LongArray(0), 10))
    }

    @Test
    fun theNewestMessageAPushShows() {
        assertEquals(500L, Notifications.newest(JSONObject().put("ts", 500).put("lines", JSONArray().put(line("A", "a", "x", 400)))))
        assertEquals(400L, Notifications.newest(JSONObject().put("lines", JSONArray().put(line("A", "a", "x", 300)).put(line("A", "a", "y", 400)))))
        assertNull(Notifications.newest(JSONObject().put("body", "no lines")))
        assertNull(Notifications.newest(JSONObject().put("lines", JSONArray().put(JSONObject().put("body", "no time")))))
    }

    @Test
    fun concurrentShadeClearsDoNotLeaveAnOrphanedSummary() {
        val changes = HashMap<String, Pair<CharSequence?, Long>>()
        // Both chats are still reported in activeNotifications while Android applies cancels asynchronously.
        val active = linkedMapOf<String, CharSequence>("cnv_a" to "Ada", "cnv_b" to "Bo")
        val afterFirst = Notifications.mergeShade(active, changes, now = 1_000L, removed = "cnv_a")
        assertEquals(mapOf<String, CharSequence>("cnv_b" to "Bo"), afterFirst)
        // Second clear arrives 10ms later while active still has cnv_a: both are gone, so summary cancels.
        val afterSecond = Notifications.mergeShade(active, changes, now = 1_010L, removed = "cnv_b")
        assertTrue(afterSecond.isEmpty())
        // A fresh quiet chat added while active does not list it yet is included.
        val afterAdd = Notifications.mergeShade(emptyMap(), changes, now = 1_020L, added = "cnv_c", title = "Cy")
        assertEquals(mapOf<String, CharSequence>("cnv_c" to "Cy"), afterAdd)
        // Once settle window passes, stale notes expire and activeNotifications is trusted again.
        val settled = Notifications.mergeShade(emptyMap(), changes, now = 10_000L)
        assertTrue(settled.isEmpty())
    }

    @Test
    fun receiverPathSegmentsAreValidatedAndEncoded() {
        assertEquals("cnv_123-abc", Notifications.encodePathSegment("cnv_123-abc"))
        assertEquals("a%2Fb", Notifications.encodePathSegment("a/b"))
        assertEquals("..%2Fadmin", Notifications.encodePathSegment("../admin"))
        assertEquals("id%3Fx%3D1%23frag", Notifications.encodePathSegment("id?x=1#frag"))
        assertEquals("100%25%20ok", Notifications.encodePathSegment("100% ok"))
        assertEquals("caf%C3%A9", Notifications.encodePathSegment("café"))

        assertNull(Notifications.encodePathSegment(null))
        assertNull(Notifications.encodePathSegment(""))
        assertNull(Notifications.encodePathSegment("."))
        assertNull(Notifications.encodePathSegment(".."))
        assertNull(Notifications.encodePathSegment("id\r\nX-Test: 1"))
        assertNull(Notifications.encodePathSegment("id\u0000"))

        assertEquals("/api/conversations/cnv_1/send", Notifications.replyPath("cnv_1"))
        assertEquals("/api/conversations/..%2Fadmin/send", Notifications.replyPath("../admin"))
        assertNull(Notifications.replyPath(".."))

        assertEquals("/api/calls/call-1/decline", Notifications.declinePath("call-1"))
        assertEquals("/api/calls/call%2F1%3Fa%3Db/decline", Notifications.declinePath("call/1?a=b"))
        assertNull(Notifications.declinePath("."))

        assertEquals("/api/mail/triage/..%2Fevil/vote", Notifications.Mark.LESS.path("../evil", true))
        assertEquals("/api/messages/..%2Fevil/feedback", Notifications.Mark.LESS.path("../evil", false))
        assertNull(Notifications.Mark.LESS.path("..", true))
        assertNull(Notifications.Mark.LESS.path("", false))
        assertEquals("/api/loudness/answers", Notifications.Mark.COULD_WAIT.path("..", false))
    }

    @Test
    fun receiverTimeoutStaysBelowGoAsyncCutoffAndSplitsAcrossOrigins() {
        assertTrue(Notifications.RECEIVER_TIMEOUT_MS in 1..8_000)
        val single = Hub.splitTimeout(Notifications.RECEIVER_TIMEOUT_MS, 1)
        assertNotNull(single)
        assertTrue(single!!.first > 0 && single.second > 0)
        assertTrue(single.first + single.second <= Notifications.RECEIVER_TIMEOUT_MS)

        val firstOfTwo = Hub.splitTimeout(Notifications.RECEIVER_TIMEOUT_MS, 2)
        assertNotNull(firstOfTwo)
        assertTrue((firstOfTwo!!.first + firstOfTwo.second) * 2 <= Notifications.RECEIVER_TIMEOUT_MS)

        assertNull(Hub.splitTimeout(50, 1))
        assertNull(Hub.splitTimeout(5_000, 0))
    }

    @Test
    fun hubReadCappedEnforcesByteLimit() {
        val data = ByteArray(16) { it.toByte() }
        assertArrayEquals(data, Hub.readCapped(ByteArrayInputStream(data), 32))
        assertArrayEquals(data, Hub.readCapped(ByteArrayInputStream(data), 16))
        assertNull(Hub.readCapped(ByteArrayInputStream(data), 15))
    }

    @Test
    fun looksDownsamplesAvatarsAndWritesCacheAtomically() {
        assertEquals(1, Looks.calculateInSampleSize(192, 192, 216))
        assertEquals(1, Looks.calculateInSampleSize(216, 216, 216))
        assertEquals(2, Looks.calculateInSampleSize(432, 432, 216))
        assertEquals(16, Looks.calculateInSampleSize(4096, 4096, 216))
        assertEquals(1, Looks.calculateInSampleSize(0, 100, 216))

        val extreme = Looks.calculateInSampleSize(200, 50_000, 216)
        assertTrue((200L / extreme) * (50_000L / extreme) <= 1_048_576L)

        val dir = Files.createTempDirectory("looks-cache").toFile()
        try {
            val target = File(dir, "avatar")
            Looks.writeAtomic(dir, target, byteArrayOf(1, 2, 3))
            assertArrayEquals(byteArrayOf(1, 2, 3), target.readBytes())
            Looks.writeAtomic(dir, target, byteArrayOf(4, 5, 6, 7))
            assertArrayEquals(byteArrayOf(4, 5, 6, 7), target.readBytes())
            assertEquals(listOf("avatar"), dir.listFiles()!!.map { it.name })
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun uploadConflictParserHandlesNonJsonSafely() {
        assertEquals(1024L, Uploads.parseConflictReceived("""{"received":1024}"""))
        assertEquals(0L, Uploads.parseConflictReceived("""{"received":0}"""))
        assertNull(Uploads.parseConflictReceived("""{"received":-5}"""))
        assertNull(Uploads.parseConflictReceived("""{"error":"already complete"}"""))
        assertNull(Uploads.parseConflictReceived("already complete"))
        assertNull(Uploads.parseConflictReceived(""))
    }

    @Test
    fun stalePushCheckOnlyRunsForDelayedRegularMessagesAndFailsOpen() {
        val now = 1_750_000_000_000L
        val staleTs = now - 60_000L
        val freshTs = now - 5_000L

        assertEquals(
            "/api/push/still-unread?tag=cnv_1&ts=$staleTs",
            Notifications.staleCheckPath(JSONObject().put("conversationId", "cnv_1").put("ts", staleTs), now),
        )
        assertEquals(
            "/api/push/still-unread?tag=cnv_1&ts=$staleTs",
            Notifications.staleCheckPath(JSONObject().put("conversationId", "cnv_1").put("lines", JSONArray().put(line("A", "a", "hi", staleTs))), now),
        )
        assertNull(Notifications.staleCheckPath(JSONObject().put("conversationId", "cnv_1").put("ts", freshTs), now))
        assertNull(Notifications.staleCheckPath(JSONObject().put("conversationId", "cnv_1").put("ts", 500L), now))
        assertNull(Notifications.staleCheckPath(JSONObject().put("conversationId", "cnv_1").put("ts", staleTs).put("keep", true), now))
        assertNull(Notifications.staleCheckPath(JSONObject().put("conversationId", "cnv_1").put("ts", staleTs).put("test", true), now))
        assertNull(Notifications.staleCheckPath(JSONObject().put("conversationId", "cnv_1").put("ts", staleTs).put("call", JSONObject().put("id", "c1")), now))

        assertFalse(Notifications.parseStillUnread(200, """{"unread":false}"""))
        assertTrue(Notifications.parseStillUnread(200, """{"unread":true}"""))
        assertTrue(Notifications.parseStillUnread(200, """{}"""))
        assertTrue(Notifications.parseStillUnread(500, """{"unread":false}"""))
        assertTrue(Notifications.parseStillUnread(0, ""))
    }

    @Test
    fun clearedHighWaterMarkIsMonotonicBoundedAndSurvivesRoundTrip() {
        val map = LinkedHashMap<String, Long>()
        assertTrue(Notifications.recordCleared(map, "cnv_a", 100L, max = 2))
        // An older or equal upTo does not regress the mark.
        assertFalse(Notifications.recordCleared(map, "cnv_a", 50L, max = 2))
        assertFalse(Notifications.recordCleared(map, "cnv_a", 100L, max = 2))
        assertEquals(100L, map["cnv_a"])

        // Recording a newer upTo refreshes LRU order before evicting the eldest entry.
        assertTrue(Notifications.recordCleared(map, "cnv_b", 200L, max = 2))
        assertTrue(Notifications.recordCleared(map, "cnv_a", 150L, max = 2))
        assertTrue(Notifications.recordCleared(map, "cnv_c", 300L, max = 2))
        assertEquals(listOf("cnv_a", "cnv_c"), map.keys.toList())
        assertEquals(150L, map["cnv_a"])
        assertEquals(300L, map["cnv_c"])

        val encoded = Notifications.encodeCleared(map)
        val decoded = Notifications.decodeCleared(encoded)
        assertEquals(listOf("cnv_a", "cnv_c"), decoded.keys.toList())
        assertEquals(150L, decoded["cnv_a"])
        assertEquals(300L, decoded["cnv_c"])
        assertTrue(Notifications.decodeCleared("not-json").isEmpty())
    }

    @Test
    fun clearedHighWaterMarkAndGenerationFilterOrSuppressRaceyPushes() {
        val lines = listOf(
            Notifications.Line("Ada", "ada", "old", 100L),
            Notifications.Line("Ada", "ada", "new", 200L),
        )
        // All lines at or before clearedUpTo are dropped.
        assertTrue(Notifications.filterUnreadLines(lines, hasExplicitTs = true, clearedUpTo = 200L, keep = false).isEmpty())
        // Partial clear keeps only lines newer than clearedUpTo.
        assertEquals(listOf("new"), Notifications.filterUnreadLines(lines, hasExplicitTs = true, clearedUpTo = 100L, keep = false).map { it.body })
        // Keep notifications and payloads without an explicit timestamp are never filtered.
        assertEquals(2, Notifications.filterUnreadLines(lines, hasExplicitTs = true, clearedUpTo = 200L, keep = true).size)
        assertEquals(2, Notifications.filterUnreadLines(lines, hasExplicitTs = false, clearedUpTo = 200L, keep = false).size)

        // Plain post clear checks: upTo, generation bump (unconditional local clear), and keep immunity.
        assertTrue(Notifications.isCleared(ts = 100L, clearedUpTo = 100L, keep = false, startGen = 0L, currentGen = 0L))
        assertFalse(Notifications.isCleared(ts = 101L, clearedUpTo = 100L, keep = false, startGen = 0L, currentGen = 0L))
        assertTrue(Notifications.isCleared(ts = 999L, clearedUpTo = null, keep = false, startGen = 0L, currentGen = 1L))
        assertFalse(Notifications.isCleared(ts = 999L, clearedUpTo = null, keep = false, startGen = 1L, currentGen = 1L))
        assertFalse(Notifications.isCleared(ts = 100L, clearedUpTo = 200L, keep = true, startGen = 0L, currentGen = 1L))
    }
}
