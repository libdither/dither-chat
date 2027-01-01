package org.libdither.chat

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import org.json.JSONObject
import java.net.URLEncoder
import java.util.concurrent.Executors

/**
 * Message notifications, from the hub's push payload (webpush.ts pushPayload), as the web app's sw.js shows them.
 * The push's tier says which kind it is (docs/android.md). An alert or a Conversation is a conversation notification:
 * one per conversation, its last few messages in MessagingStyle, linked to a long-lived shortcut so Android draws the
 * conversation's picture on the left with the network's mark as its badge, each a row of its own. A row of the ranked
 * list is a plain notification, all of them in one bundle that Android orders by importance.
 *
 * Implementation is decomposed across [NotificationChannels], [AvatarCache] ([Looks]), [NotificationRender], and
 * [NotificationActions].
 */
object Notifications {
    const val MESSAGES = NotificationChannels.MESSAGES
    const val QUIET = NotificationChannels.QUIET
    const val LIST = NotificationChannels.LIST
    const val CALLS = NotificationChannels.CALLS
    const val PLAYING = NotificationChannels.PLAYING
    const val RINGS = NotificationChannels.RINGS
    const val UPLOADS = NotificationChannels.UPLOADS
    const val REPLY = "reply"
    internal const val RECEIVER_TIMEOUT_MS = NotificationActions.RECEIVER_TIMEOUT_MS
    /** Delayed pushes at least this old ask the hub whether their chat is still unread before buzzing (matches sw.js). */
    internal const val STALE_CHECK_MS = 30_000L
    internal const val EPOCH_MS_FLOOR = 1_000_000_000_000L
    internal const val STALE_TIMEOUT_MS = 1_500

    /** Path to `/api/push/still-unread` for a delayed chat/mail push, or null when no check is needed. */
    internal fun staleCheckPath(d: JSONObject, nowMs: Long = System.currentTimeMillis()): String? {
        if (d.optBoolean("test") || d.optBoolean("keep")) return null
        if (d.optJSONObject("call")?.optString("id")?.isNotEmpty() == true) return null
        val tag = d.optString("conversationId").ifEmpty { null } ?: return null
        val ts = newest(d) ?: return null
        if (ts < EPOCH_MS_FLOOR || nowMs - ts < STALE_CHECK_MS) return null
        return "/api/push/still-unread?tag=${URLEncoder.encode(tag, "UTF-8")}&ts=$ts"
    }

    /** Fail-open parser for `/api/push/still-unread`: only suppresses on an explicit `{ unread: false }` 2xx answer. */
    internal fun parseStillUnread(code: Int, text: String): Boolean {
        if (code !in 200..299) return true
        val body = runCatching { JSONObject(text) }.getOrNull() ?: return true
        return body.opt("unread") != false
    }

    internal fun runAsync(receiver: BroadcastReceiver, block: () -> Unit) = NotificationActions.runAsync(receiver, block)

    internal fun encodePathSegment(raw: String?): String? = NotificationActions.encodePathSegment(raw)

    internal fun replyPath(conv: String?): String? = NotificationActions.replyPath(conv)

    internal fun declinePath(call: String?): String? = NotificationActions.declinePath(call)

    fun shortcutId(conv: String) = "conv:$conv"

    fun channels(c: Context) = NotificationChannels.ensure(c)

    fun open(c: Context, hash: String?, code: Int): PendingIntent =
        PendingIntent.getActivity(
            c,
            code,
            Intent(c, MainActivity::class.java).putExtra(MainActivity.EXTRA_HASH, hash),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

    /** A visit can have a message even with activity logging off. Neither id is part of a regular chat link. */
    internal fun chatHash(conv: String, nid: String?, messageId: String?): String {
        val params = listOfNotNull(
            nid?.let { "n=${encodePathSegment(it)}" },
            messageId?.takeIf { it.startsWith("msg_") || it.startsWith("mml_") }?.let { "nm=${encodePathSegment(it)}" },
        )
        return "/inbox/c/$conv" + if (params.isEmpty()) "" else params.joinToString("&", "?")
    }

    /** Only a chat message from chatHash can start a context GET. Mail has its own timeline. */
    internal fun tappedMessage(hash: String?): String? =
        hash?.let { Regex("""/inbox/c/[\w-]+\?(?:n=[^&]*&)?nm=(msg_[\w-]+)""").matchEntire(it)?.groupValues?.get(1) }

    fun show(c: Context, d: JSONObject) {
        channels(c)
        // Read on some device: its notification goes, quietly, and that is no outcome of the notification's own.
        // Only what was read: a newer message that came after the read stays (`upTo`, docs/notifications.md).
        d.optString("clear").ifEmpty { null }?.let { first ->
            NotificationRender.clear(c, first, if (d.opt("upTo") is Number) d.getLong("upTo") else null, d.optLong("revision"))
            d.optJSONArray("more")?.let { more ->
                for (i in 0 until more.length()) {
                    val item = more.optJSONObject(i) ?: continue
                    val tag = item.optString("clear").ifEmpty { null } ?: continue
                    NotificationRender.clear(c, tag, if (item.opt("upTo") is Number) item.getLong("upTo") else null, item.optLong("revision"))
                }
            }
            return
        }
        val conv = d.optString("conversationId").ifEmpty { null }
        val inbox = d.optBoolean("inbox")
        val test = d.optBoolean("test")
        val nid = d.optString("nid").ifEmpty { null }
        val device = d.optString("device")
        outcome(c, nid, device, "delivered")
        // The page is on screen and raises its own toast from the live socket.
        if (!test && MainActivity.resumed != null) return outcome(c, nid, device, "suppressed")
        if (!c.getSystemService(NotificationManager::class.java).areNotificationsEnabled()) return outcome(c, nid, device, "blocked")
        // A call ringing you (docs/calls.md "Ringing"): it rings, with Answer and Decline, until it stops ringing.
        d.optJSONObject("call")?.takeIf { it.optString("id").isNotEmpty() }?.let { call ->
            val app = c.applicationContext
            Thread {
                runCatching { NotificationRender.ring(app, d, call) }
                    .onFailure { Crashes.note(app, "/android/ring", it) }
                    .onSuccess { outcome(app, nid, device, if (it) "shown" else "suppressed") }
            }.start()
            return
        }
        // A request waiting on you (docs/add.md): a row of its own, opening it under Requests.
        val request = d.optString("requestId").ifEmpty { null }
        // A notice (docs/notices.md): its conversation is its group, and a tap opens it under Notices.
        val notice = d.optString("noticeId").ifEmpty { null }
        val tier = tierOf(d)
        // The push's id rides in the hash, so the page can say which visit the tap led to (docs/activity.md).
        val n = if (nid != null) "?n=$nid" else ""
        val hash = when {
            notice != null -> "/notices/$notice$n"
            conv != null -> chatHash(conv, nid, d.optString("messageId").takeUnless { d.optBoolean("keep") })
            request != null -> "/requests/$request$n"
            inbox || tier == "digest" -> "/inbox$n"
            else -> null
        }
        val title = d.optString("title", "dither-chat")
        val app = c.applicationContext
        val canReply = conv != null && d.optBoolean("canReply")
        val replyTo = if (canReply) d.optString("replyTo").ifEmpty { null } else null
        // Snapshot the clear generation before leaving the receiver thread so an unconditional local clear arriving
        // while avatars are downloading suppresses this in-flight push without affecting later pushes.
        val clearKey = conv ?: notice?.let { "notice:$it" } ?: request?.let { "request:$it" }
        val startGen = clearKey?.let { NotificationRender.clearGeneration(it) }
        // Pictures come from the hub: off the thread the push arrived on.
        Thread {
            val checkPath = staleCheckPath(d)
            if (checkPath != null) {
                val unread = runCatching { Hub.request(app, "GET", checkPath, timeoutMs = STALE_TIMEOUT_MS, capTotal = true) }
                    .map { (code, text) -> parseStillUnread(code, text) }
                    .getOrDefault(true)
                if (!unread) {
                    outcome(app, nid, device, "suppressed")
                    return@Thread
                }
            }
            if (d.optLong("soundUntil", Long.MAX_VALUE) <= System.currentTimeMillis()) d.put("alert", false)
            val result = if (tier == "digest") {
                NotificationRender.listRow(app, conv ?: request?.let { "request:$it" } ?: "inbox", d, hash, nid, device, marksOf(d, tier), startGen)
            } else if (notice != null) {
                // Not a conversation: no shortcut, no Conversations section. One plain notification per group (tagged
                // with it, so the hub's clear takes it away), sounding only when the hub says so.
                val look = Looks.of(app, d.optString("network"), d.optString("icon").ifEmpty { null }, title)
                NotificationRender.post(app, conv ?: "notice:$notice", title, d.optString("body"), hash, nid = nid, device = device, look = look, quiet = tier == "quiet" || !d.optBoolean("alert", true), marks = marksOf(d, tier), ts = newest(d), keep = d.optBoolean("keep"), startGen = startGen, payload = d)
            } else if (conv != null) {
                NotificationRender.conversation(app, conv, d, tier, hash, replyTo, canReply, nid, device, startGen)
            } else {
                val tag = request?.let { "request:$it" } ?: if (inbox) NotificationRender.DIGEST else "dither"
                val look = Looks.of(app, d.optString("network"), d.optString("icon").ifEmpty { null }, title)
                NotificationRender.post(app, tag, title, d.optString("body"), hash, nid = nid, device = device, look = look, quiet = tier == "quiet" || !d.optBoolean("alert", true), ts = newest(d), keep = d.optBoolean("keep"), startGen = startGen)
            }
            when (result) {
                NotificationRender.PostResult.SHOWN -> outcome(app, nid, device, "shown", seen(app, d, tier, conv ?: notice?.let { "notice:$it" }))
                NotificationRender.PostResult.SUPPRESSED -> outcome(app, nid, device, "suppressed")
                NotificationRender.PostResult.DROPPED -> {}
            }
        }.start()
    }

    internal fun seen(c: Context, d: JSONObject, tier: String, own: String?): JSONObject? =
        NotificationRender.seen(c, d, tier, own)

    internal fun tierOf(d: JSONObject): String = NotificationRender.tierOf(d)

    fun outcome(c: Context, nid: String?, device: String?, event: String, seen: JSONObject? = null) =
        NotificationActions.outcome(c, nid, device, event, seen)

    /** `closes` applies only to the old actions. A chat closes only on reaching Inbox. */
    enum class Mark(val id: String, val label: String, val closes: Boolean) {
        ALERT("alert", "Should have alerted", false),
        CALM("calm", "Not urgent", true),
        LESS("less", "Less like this", true),
        WORTH("worth", "Worth it", true),
        COULD_WAIT("could_wait", "Could have waited", true),
        LOUDER("louder", "Louder", false),
        QUIETER("quieter", "Quieter", true);

        /** An answer to the scale (POST /api/loudness/answers), or a mark (the routes below). */
        val answer: Boolean get() = this == WORTH || this == COULD_WAIT || this == LOUDER || this == QUIETER

        /** Where it goes: the answers' route, mail's vote, or a message's feedback; null if [message] is invalid. */
        fun path(message: String, mail: Boolean): String? {
            if (answer) return "/api/loudness/answers"
            val encoded = encodePathSegment(message) ?: return null
            return if (mail) "/api/mail/triage/$encoded/vote" else "/api/messages/$encoded/feedback"
        }

        /** What the hub is told. */
        fun body(message: String = ""): JSONObject = when (this) {
            ALERT -> JSONObject().put("alert", true)
            CALM -> JSONObject().put("alert", false)
            LESS -> JSONObject().put("less", true)
            else -> JSONObject().put("messageId", message).put("answer", id).put("source", "notification")
        }

        companion object {
            fun of(id: String?): Mark? = entries.firstOrNull { it.id == id }
        }
    }

    enum class Level(val id: String, val channel: String?) {
        SOUND("sound", MESSAGES), REGULAR("regular", NotificationChannels.REGULAR), SILENT("silent", QUIET), INBOX("inbox", null);

        val label get() = id.replaceFirstChar(Char::uppercaseChar)

        fun step(mark: Mark): Level? = when (mark) {
            Mark.QUIETER -> entries.getOrNull(ordinal + 1)
            Mark.LOUDER -> entries.getOrNull(ordinal - 1)
            else -> null
        }

        fun marks(message: String, original: Level = this, previous: String? = null) =
            Marks(message, false, listOf(Mark.QUIETER, Mark.LOUDER).filter { step(it) != null }, this, original, previous)

        companion object {
            // Chat importance is the hub's loudness divided by 100. Split Show at its midpoint.
            fun of(d: JSONObject, tier: String) = when {
                tier == "push" && d.optBoolean("alert", true) -> SOUND
                tier == "push" || d.optDouble("importance", 0.0) >= 0.55 -> REGULAR
                else -> SILENT
            }
        }
    }

    /** The message a notification is about and the marks it offers. Mail's marks go to mail's own route. */
    class Marks(
        val messageId: String,
        val mail: Boolean,
        val offered: List<Mark>,
        val level: Level? = null,
        val original: Level? = null,
        val previous: String? = null,
    ) {
        // Android can hide a conversation's subtext and show a single Silent row just like Regular.
        fun label(mark: Mark): String {
            val next = level?.step(mark)
            return if (mark == Mark.QUIETER && next != null) "Quieter → ${next.label}" else mark.label
        }
    }

    internal fun marksOf(d: JSONObject, tier: String): Marks? = NotificationRender.marksOf(d, tier)

    /** Equal timestamps allow upgrades and refreshes, but a silent update cannot displace a Sound. */
    internal data class Display(val ts: Long, val alert: Boolean, val soundRevision: Long = 0L) {
        fun outranks(incoming: Long, sounds: Boolean) = ts > incoming || (ts == incoming && alert && !sounds)
    }

    internal fun soundRevision(d: JSONObject): Long =
        if (d.optBoolean("alert", true)) d.optLong("soundRevision", d.optLong("revision")) else 0L

    internal data class Sound(val alert: Boolean, val revision: Long)

    internal fun seenMessageId(d: JSONObject): String? =
        d.optString("seenMessageId").ifEmpty { d.optString("messageId") }.ifEmpty { null }

    /** Android can lag behind notify(). Bridge that gap when two avatar downloads finish together.
     * Called under the same lock as the active-notifications check and notify(). */
    internal class PostedTimes(private val settleMs: Long) {
        private val posted = HashMap<String, Pair<Display, Long>>()

        fun newer(tag: String, incoming: Long?, active: List<Display>, now: Long, alert: Boolean = false): Boolean {
            if (incoming == null) return false
            posted.values.removeIf { now - it.second >= settleMs }
            return active.any { it.outranks(incoming, alert) } || posted[tag]?.first?.outranks(incoming, alert) == true
        }

        /** A silent replacement inherits the last Sound. Dismissal never erases the durable watermark. */
        fun sound(tag: String, alert: Boolean, revision: Long, active: List<Display>, now: Long, persisted: Long): Sound {
            val recent = posted[tag]?.takeIf { now - it.second < settleMs }?.first
            val heard = maxOf(persisted, recent?.soundRevision ?: 0L, active.maxOfOrNull { it.soundRevision } ?: 0L)
            val ring = alert && (revision == 0L || revision > heard)
            return Sound(ring, if (ring) maxOf(heard, revision) else heard)
        }

        fun record(tag: String, ts: Long?, now: Long, alert: Boolean = false, soundRevision: Long = 0L) {
            if (ts == null) posted.remove(tag) else posted[tag] = Display(ts, alert, soundRevision) to now
        }
    }

    internal fun newest(d: JSONObject): Long? = NotificationRender.newest(d)

    internal fun unreadAfter(ts: LongArray, upTo: Long?): List<Int> = NotificationRender.unreadAfter(ts, upTo)

    internal fun recordCleared(map: LinkedHashMap<String, Long>, tag: String, upTo: Long, max: Int = 256): Boolean =
        NotificationRender.recordCleared(map, tag, upTo, max)

    internal fun encodeCleared(map: Map<String, Long>): String = NotificationRender.encodeCleared(map)

    internal fun decodeCleared(raw: String?): LinkedHashMap<String, Long> = NotificationRender.decodeCleared(raw)

    internal fun filterUnreadLines(lines: List<Line>, hasExplicitTs: Boolean, clearedUpTo: Long?, keep: Boolean): List<Line> =
        NotificationRender.filterUnreadLines(lines, hasExplicitTs, clearedUpTo, keep)

    internal fun isCleared(ts: Long?, clearedUpTo: Long?, keep: Boolean, startGen: Long?, currentGen: Long): Boolean =
        NotificationRender.isCleared(ts, clearedUpTo, keep, startGen, currentGen)

    /** One message in a notification, from the payload's `lines`. */
    internal class Line(val author: String, val key: String, val body: String, val ts: Long)

    /** What a push says of its chat: its name, whether it is a group, its unread lines and where its pictures are. */
    internal class Chat(private val d: JSONObject) {
        private val title = d.optString("title", "dither-chat")
        private val cv = d.optJSONObject("conv")
        val group = cv != null && cv.optString("shape", "direct") != "direct"
        val name = cv?.optString("title")?.ifEmpty { null } ?: title
        private val sender = d.optJSONObject("sender")
        val senderKey = sender?.optString("key")?.ifEmpty { null } ?: title
        private val icons = d.optJSONObject("icons")
        private val now = System.currentTimeMillis()
        val lines: List<Line> = d.optJSONArray("lines")?.let { a ->
            (0 until a.length()).mapNotNull { a.optJSONObject(it) }.map { l ->
                Line(l.optString("author", "?"), l.optString("key").ifEmpty { l.optString("author", "?") }, l.optString("body"), l.optLong("ts", now))
            }
        }?.takeIf { it.isNotEmpty() }
            // An older hub sends one message as title and body, and so does a request.
            ?: listOf(Line(sender?.optString("name")?.ifEmpty { null } ?: title, senderKey, d.optString("body"), if (d.opt("ts") is Number) d.getLong("ts") else now))
        val last get() = lines.last()

        /** A line outside MessagingStyle: in a group it says who wrote it. */
        fun text(l: Line) = if (group) "${l.author}: ${l.body}" else l.body

        /** Every picture the push names. */
        fun pictures(): List<String> = buildList {
            icons?.keys()?.forEach { k -> icons.optString(k).ifEmpty { null }?.let(::add) }
            sender?.optString("icon")?.ifEmpty { null }?.let(::add)
            cv?.optString("icon")?.ifEmpty { null }?.let(::add)
            d.optString("icon").ifEmpty { null }?.let(::add)
        }

        fun iconOf(key: String): String? =
            icons?.optString(key)?.ifEmpty { null }
                ?: (if (key == senderKey) sender?.optString("icon")?.ifEmpty { null } else null)
                // An older hub's one picture is the sender's, else the conversation's.
                ?: (if (sender == null && !group) d.optString("icon").ifEmpty { null } else null)

        /** Where the chat's picture is: the group's or server's, or for a DM the person's. The first that loads is it. */
        fun icon(): List<String> =
            if (group) listOfNotNull(cv?.optString("icon")?.ifEmpty { null }) else listOfNotNull(iconOf(senderKey), iconOf(last.key))
    }

    internal fun mergeShade(
        active: Map<String, CharSequence>,
        changes: MutableMap<String, Pair<CharSequence?, Long>>,
        now: Long,
        added: String? = null,
        removed: String? = null,
        title: CharSequence? = null,
    ): LinkedHashMap<String, CharSequence> = NotificationRender.mergeShade(active, changes, now, added, removed, title)

    fun sortKey(importance: Double, ts: Long): String = NotificationRender.sortKey(importance, ts)

    fun post(
        c: Context,
        tag: String,
        title: String,
        body: String,
        hash: String?,
        sticky: Boolean = false,
        nid: String? = null,
        device: String? = null,
        look: Looks.Look? = null,
        quiet: Boolean = false,
        marks: Marks? = null,
        ts: Long? = null,
        keep: Boolean = false,
        channel: String? = null,
    ) {
        NotificationRender.post(c, tag, title, body, hash, sticky, nid, device, look, quiet, marks, ts, keep, channel)
    }

    fun activeItems(c: Context) = NotificationRender.activeItems(c)

    fun replied(c: Context, conv: String, text: String) = NotificationRender.replied(c, conv, text)

    fun marked(c: Context, tag: String, mark: Mark) = NotificationRender.marked(c, tag, mark)

    private val clearWork = Executors.newSingleThreadExecutor { r ->
        Thread(r, "dither-notif-clear").apply { isDaemon = true }
    }

    fun clear(c: Context, chat: String, upTo: Long? = null) = NotificationRender.clear(c, chat, upTo)

    /** Off-main-thread clear for WebView navigation and JS bridge calls, preserving FIFO clear order. */
    fun clearAsync(c: Context, chat: String, upTo: Long? = null) {
        val app = c.applicationContext
        clearWork.execute { runCatching { NotificationRender.clear(app, chat, upTo) } }
    }

    fun cancel(c: Context, tag: String) = NotificationRender.cancel(c, tag)

    fun dismissed(c: Context, tag: String, shade: Boolean = false) = NotificationRender.dismissed(c, tag, shade)
}
