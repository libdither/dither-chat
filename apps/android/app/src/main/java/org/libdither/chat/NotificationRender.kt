package org.libdither.chat

import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Person
import android.app.RemoteInput
import android.content.Context
import android.content.Intent
import android.content.LocusId
import android.content.pm.ShortcutManager
import android.graphics.Bitmap
import android.graphics.Typeface
import android.graphics.drawable.Icon
import android.media.AudioManager
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.os.SystemClock
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.StyleSpan
import org.json.JSONArray
import org.json.JSONObject
import org.libdither.chat.Notifications.Level
import java.util.Locale
import java.util.UUID
import kotlin.math.roundToInt

/**
 * Notification rendering, shade/list grouping & summaries, trimming on read, and incoming-call rings.
 */
internal object NotificationRender {
    private const val ID = 1
    // The clear can beat the ring push, or arrive while the caller's picture loads on another thread.
    // Keep just the last few call tags across process starts. Never match on the chat: it may ring again.
    private val rings = Any()
    private fun stopped(c: Context) = c.getSharedPreferences("stopped-rings", Context.MODE_PRIVATE)

    /**
     * Serializes posting and clearing of chat/mail/notice notifications so a clear push arriving before a message
     * push, or while its background thread is downloading avatars, is never lost. Lock order: [clearLock] -> [changes].
     */
    private val clearLock = Any()
    private const val CLEARED_PREFS = "cleared-chats"
    private const val CLEARED_MAX = 256
    private val clearGen = HashMap<String, Long>()
    private var clearedCache: ReadHistory? = null

    /** DROPPED leaves the visible notification and its hub clear tracking intact. */
    internal enum class PostResult { SHOWN, SUPPRESSED, DROPPED }

    internal fun clearGeneration(tag: String): Long = synchronized(clearLock) { clearGen[tag] ?: 0L }

    /** Records a monotonic `upTo` high-water mark in LRU order, returning true if the map changed. */
    internal fun recordCleared(map: LinkedHashMap<String, Long>, tag: String, upTo: Long, max: Int = CLEARED_MAX): Boolean {
        val prev = map[tag]
        if (prev != null && prev >= upTo) return false
        map.remove(tag)
        map[tag] = upTo
        while (map.size > max) {
            val eldest = map.keys.iterator().next()
            map.remove(eldest)
        }
        return true
    }

    internal fun encodeCleared(map: Map<String, Long>): String = JSONArray().apply {
        for ((tag, upTo) in map) put(JSONArray().put(tag).put(upTo))
    }.toString()

    internal fun decodeCleared(raw: String?): LinkedHashMap<String, Long> {
        val out = LinkedHashMap<String, Long>()
        if (raw.isNullOrEmpty()) return out
        val arr = runCatching { JSONArray(raw) }.getOrNull() ?: return out
        for (i in 0 until arr.length()) {
            val pair = arr.optJSONArray(i) ?: continue
            if (pair.length() < 2) continue
            val tag = pair.optString(0).ifEmpty { continue }
            val upTo = if (pair.opt(1) is Number) pair.getLong(1) else continue
            recordCleared(out, tag, upTo)
        }
        return out
    }

    internal fun filterUnreadLines(
        lines: List<Notifications.Line>,
        hasExplicitTs: Boolean,
        clearedUpTo: Long?,
        keep: Boolean,
    ): List<Notifications.Line> {
        if (keep || clearedUpTo == null || !hasExplicitTs) return lines
        return lines.filter { it.ts > clearedUpTo }
    }

    internal fun isCleared(
        ts: Long?,
        clearedUpTo: Long?,
        keep: Boolean,
        startGen: Long?,
        currentGen: Long,
    ): Boolean {
        if (keep) return false
        if (startGen != null && currentGen != startGen) return true
        if (ts != null && clearedUpTo != null && ts <= clearedUpTo) return true
        return false
    }

    /** The third field is optional so existing [tag, upTo] records and older hubs remain readable. */
    internal class ReadHistory(raw: String? = null) {
        private data class Mark(val upTo: Long, val revision: Long)
        private val marks = LinkedHashMap<String, Mark>()

        init {
            val items = runCatching { JSONArray(raw ?: "[]") }.getOrNull()
            for (i in 0 until (items?.length() ?: 0)) {
                val row = items?.optJSONArray(i) ?: continue
                val tag = row.optString(0).ifEmpty { continue }
                if (row.opt(1) is Number) record(tag, row.getLong(1), row.optLong(2))
            }
        }

        fun record(tag: String, upTo: Long, revision: Long): Boolean {
            val old = marks[tag]
            if (old != null) {
                if (newerThanClear(old.revision, revision)) return false
                if (!newerThanClear(revision, old.revision) && old.upTo > upTo) return false
                if (old.upTo == upTo && old.revision >= revision) return false
            }
            marks.remove(tag)
            marks[tag] = Mark(upTo, revision)
            if (marks.size > CLEARED_MAX) marks.remove(marks.keys.first())
            return true
        }

        fun through(tag: String, revision: Long): Long? =
            marks[tag]?.takeUnless { newerThanClear(revision, it.revision) }?.upTo

        fun encode(): String = JSONArray().apply {
            for ((tag, mark) in marks) put(JSONArray().put(tag).put(mark.upTo).put(mark.revision))
        }.toString()
    }

    internal fun newerThanClear(revision: Long, cleared: Long) = cleared > 0 && revision > cleared

    private fun loadCleared(c: Context) = clearedCache ?: ReadHistory(
        c.getSharedPreferences(CLEARED_PREFS, Context.MODE_PRIVATE).getString("items", null),
    ).also { clearedCache = it }

    // Accessed under clearLock. Keep the bounded Sound history separate from read and dismissal state.
    private var heardCache: LinkedHashMap<String, Long>? = null

    private fun heard(c: Context) = heardCache ?: decodeCleared(
        c.getSharedPreferences(CLEARED_PREFS, Context.MODE_PRIVATE).getString("sounds", null),
    ).also { heardCache = it }

    private fun remember(c: Context, tag: String, ts: Long?, sound: Notifications.Sound) {
        posted.record(tag, ts, SystemClock.elapsedRealtime(), sound.alert, sound.revision)
        if (sound.revision > 0 && recordCleared(heard(c), tag, sound.revision)) {
            c.getSharedPreferences(CLEARED_PREFS, Context.MODE_PRIVATE).edit().putString("sounds", encodeCleared(heard(c))).commit()
        }
    }

    private fun noteCleared(c: Context, tag: String, upTo: Long?, revision: Long) {
        if (upTo == null) {
            clearGen[tag] = (clearGen[tag] ?: 0L) + 1L
            return
        }
        val map = loadCleared(c)
        if (map.record(tag, upTo, revision)) {
            c.getSharedPreferences(CLEARED_PREFS, Context.MODE_PRIVATE).edit().putString("items", map.encode()).commit()
        }
    }

    private fun shownTime(n: Notification, list: Boolean): Long? =
        if (list) n.extras.getLongArray(LINE_TS)?.maxOrNull() ?: n.`when`.takeIf { it > 0 }
        else if (n.extras.containsKey(TS)) n.extras.getLong(TS) else null

    /** Under clearLock, before changing either representation of the chat. Equal times allow a late escalation. */
    private fun newerShowing(c: Context, tag: String, incoming: Long?, alert: Boolean): Boolean {
        if (incoming == null) return false
        return posted.newer(tag, incoming, displays(c, tag), SystemClock.elapsedRealtime(), alert)
    }

    private fun displays(c: Context, tag: String) = nm(c).activeNotifications
        .filter { it.id == ID && (it.tag == tag || it.tag == "list:$tag") }
        .mapNotNull { row ->
            val extras = row.notification.extras
            shownTime(row.notification, row.tag != tag)?.let { Notifications.Display(it, extras.getBoolean(ALERT), extras.getLong(SOUND_REVISION)) }
        }

    /** Active non-summary, non-call notifications for WebView catch-up tidying (`notifications.list`). */
    fun activeItems(c: Context): JSONArray = synchronized(clearLock) {
        val out = JSONArray()
        for (s in nm(c).activeNotifications) {
            if (s.id != ID) continue
            val rawTag = s.tag ?: continue
            if (rawTag == SHADE_GROUP || rawTag == LIST_GROUP || rawTag == DIGEST || rawTag.startsWith("call:")) continue
            val n = s.notification
            if (n.flags and Notification.FLAG_GROUP_SUMMARY != 0) continue
            val isList = rawTag.startsWith("list:")
            val tag = if (isList) rawTag.removePrefix("list:") else rawTag
            val ts = shownTime(n, isList)
            val keep = !isList && n.extras.getBoolean(KEEP)
            out.put(JSONObject().apply {
                put("tag", tag)
                if (ts != null) put("ts", ts)
                if (keep) put("keep", true)
            })
        }
        out
    }
    /** Every Silent conversation is in this group, under one summary whose tag this is too: several fold into one row. */
    private const val SHADE_GROUP = "dither-shade"
    /** Every list row is in this group, under one summary whose tag this is too. */
    private const val LIST_GROUP = "dither-list"
    /** The list shows this many rows at most. */
    private const val LIST_MAX = 20
    const val DIGEST = "dither-digest"
    /** A list row's line in the summary, kept in its extras. */
    private const val LINE = "org.libdither.chat.line"
    /** How many rows the list's summary speaks of, kept in its extras. */
    private const val COUNT = "org.libdither.chat.count"
    /** The newest message a notification shows, in the hub's milliseconds (the push's `ts`, else its last line's). */
    private const val TS = "org.libdither.chat.ts"
    /** The original notification and its reply parameters survive silent line updates. */
    private const val BASE_TS = "org.libdither.chat.baseTs"
    private const val FEEDBACK = "org.libdither.chat.feedback"
    private const val REPLY_ARGS = "org.libdither.chat.replyArgs"
    private const val REVISION = "org.libdither.chat.revision"
    private const val SOUND_REVISION = "org.libdither.chat.soundRevision"
    private const val ALERT = "org.libdither.chat.alert"
    /** A list row's lines and their times, kept in its extras so a clear can drop those already read. */
    private const val LINES = "org.libdither.chat.lines"
    private const val LINE_TS = "org.libdither.chat.lineTs"
    /** A reminder or the quiet hours' summary (the push's `keep`): no read closes it, only a tap or a swipe. */
    private const val KEEP = "org.libdither.chat.keep"
    /** How long this app's own note of what it posted or cancelled stands in for the system's list. */
    private const val SETTLE_MS = 5_000L
    private val posted = Notifications.PostedTimes(SETTLE_MS)
    /** A time in milliseconds is taken from this for the sort key, so that the newer comes first; fourteen digits. */
    private const val MAX_TS = 99_999_999_999_999L

    /** This app's own latest changes to SHADE_GROUP, by tag (title or null when cancelled); guarded by [changes]. */
    private val shadeChanges = HashMap<String, Pair<CharSequence?, Long>>()

    /** A list row as its summary needs it: its line and its place. */
    private class Row(val line: CharSequence, val sort: String)

    /** What this app last did to a list row and when: the row it posted, or null for one it cancelled. */
    private class Change(val row: Row?, val at: Long)

    /** The list as it shows: its rows by tag, and how many rows its summary speaks of (0 without one). */
    private class Listing(val rows: HashMap<String, Row>, val count: Int)

    /** This app's own latest changes to the list, by tag; the lock for everything that changes the list. */
    private val changes = HashMap<String, Change>()

    /** How many rows this app's last summary spoke of, and when it posted it. */
    private var counted: Pair<Int, Long>? = null

    private fun nm(c: Context) = c.getSystemService(NotificationManager::class.java)

    /**
     * Where it showed, for the Notification calibration page (docs/notifications.md, "Where you saw it"): on the lock
     * screen, as a heads-up, in the shade or as a row of the phone's list; whether it made a sound, vibrated or stayed
     * silent (the hub's word, then the phone's ringer and Do Not Disturb); and the tags of our other notifications
     * showing beside it. Codes and ids only, never what they say.
     */
    fun seen(c: Context, d: JSONObject, tier: String, own: String?): JSONObject? = runCatching {
        val locked = c.getSystemService(KeyguardManager::class.java)?.isKeyguardLocked
        val screenOn = c.getSystemService(PowerManager::class.java)?.isInteractive
        val alert = tier == "push" && d.optBoolean("alert", true)
        val list = tier == "digest"
        val surface = when {
            list -> "list_row"
            locked == true -> "lock"
            alert && screenOn == true -> "heads_up"
            else -> "shade"
        }
        val quietNow = nm(c).currentInterruptionFilter > NotificationManager.INTERRUPTION_FILTER_ALL
        val sound = if (!alert || quietNow) "silent" else when (c.getSystemService(AudioManager::class.java)?.ringerMode) {
            AudioManager.RINGER_MODE_NORMAL -> "sound"
            AudioManager.RINGER_MODE_VIBRATE -> "vibrate"
            AudioManager.RINGER_MODE_SILENT -> "silent"
            else -> null
        }
        val beside = JSONArray()
        nm(c).activeNotifications.mapNotNull { it.tag }.filter { it != own }.distinct().take(12).forEach { beside.put(it) }
        JSONObject().apply {
            put("surface", surface)
            if (sound != null) put("sound", sound)
            if (locked != null) put("locked", locked)
            if (screenOn != null) put("screenOn", screenOn)
            put("beside", beside)
        }
    }.getOrNull()

    /**
     * The push's tier: "push" an alert, "quiet" a Conversation, "digest" a row of the ranked list. A hub from before
     * the tiers sends only `level`, which knows the first two.
     */
    fun tierOf(d: JSONObject): String = when (val tier = d.optString("tier")) {
        "push", "quiet", "digest" -> tier
        else -> if (d.optString("level") == "quiet") "quiet" else "push"
    }

    /** Chat actions step through delivery levels. Mail, notices and legacy list pushes keep their marks. */
    fun marksOf(d: JSONObject, tier: String): Notifications.Marks? {
        val id = d.optString("messageId").ifEmpty { return null }
        val mail = d.optString("mailThreadId").isNotEmpty()
        val notice = d.optString("noticeId").isNotEmpty()
        val offered = when {
            mail -> listOf(Notifications.Mark.LESS)
            notice && tier == "push" -> listOf(Notifications.Mark.CALM)
            notice && tier == "quiet" -> listOf(Notifications.Mark.ALERT)
            notice -> listOf(Notifications.Mark.LESS, Notifications.Mark.ALERT)
            tier != "digest" -> return Level.of(d, tier).marks(id)
            else -> listOf(Notifications.Mark.QUIETER, Notifications.Mark.LOUDER)
        }
        return Notifications.Marks(id, mail, offered)
    }

    /** The newest message a push shows: the hub's `ts`, else its last line's (as sw.js `newest`); null without either. */
    fun newest(d: JSONObject): Long? {
        if (d.opt("ts") is Number) return d.getLong("ts")
        val lines = d.optJSONArray("lines") ?: return null
        val last = lines.optJSONObject(lines.length() - 1) ?: return null
        return if (last.opt("ts") is Number) last.getLong("ts") else null
    }

    /**
     * Which of a notification's lines, by their times, a read up to `upTo` leaves: those newer than it. None without
     * `upTo` (a read here, or a clear from a hub that sends none): the whole notification goes.
     */
    fun unreadAfter(ts: LongArray, upTo: Long?): List<Int> =
        if (upTo == null) emptyList() else ts.indices.filter { ts[it] > upTo }

    /**
     * Where a list row comes in its bundle, as text that sorts the way the rows should: the more important first
     * and, between two as important, the newer first.
     */
    fun sortKey(importance: Double, ts: Long): String {
        val rank = 1000 - (importance.coerceIn(0.0, 1.0) * 1000).roundToInt()
        return String.format(Locale.US, "%04d-%014d", rank, (MAX_TS - ts).coerceIn(0, MAX_TS))
    }

    /**
     * Merges active SHADE_GROUP notifications with recent local add/remove notes so concurrent clears cannot leave an
     * orphaned summary while Android is still applying an earlier cancel asynchronously.
     */
    fun mergeShade(
        active: Map<String, CharSequence>,
        changes: MutableMap<String, Pair<CharSequence?, Long>>,
        now: Long,
        added: String? = null,
        removed: String? = null,
        title: CharSequence? = null,
    ): LinkedHashMap<String, CharSequence> {
        val titles = LinkedHashMap<String, CharSequence>(active)
        changes.values.removeIf { now - it.second > SETTLE_MS }
        added?.let { changes[it] = (title ?: titles[it] ?: "") to now }
        removed?.let { changes[it] = null to now }
        for ((tag, change) in changes) {
            if (change.first != null) titles[tag] = change.first!! else titles.remove(tag)
        }
        return titles
    }

    /**
     * A conversation's notification, for an alert or a Conversation: its last few messages, each with its author as a
     * Person (name and plain round picture), linked to the conversation's shortcut. An alert is on the channel that
     * sounds and a Conversation on the silent one, the same row either way. `alert` false updates it, or posts it,
     * without sound, vibration or heads-up.
     */
    fun conversation(
        c: Context,
        conv: String,
        d: JSONObject,
        tier: String,
        hash: String?,
        replyTo: String?,
        canReply: Boolean,
        nid: String?,
        device: String?,
        startGen: Long? = null,
    ): PostResult {
        val chat = Notifications.Chat(d)
        val keep = d.optBoolean("keep")
        val explicitNewest = newest(d)
        val hasExplicitTs = explicitNewest != null
        val earlySuppressed = synchronized(clearLock) {
            if (keep) false
            else if (startGen != null && (clearGen[conv] ?: 0L) != startGen) true
            else filterUnreadLines(chat.lines, hasExplicitTs, loadCleared(c).through(conv, d.optLong("revision")), keep = false).isEmpty()
        }
        if (earlySuppressed) return PostResult.SUPPRESSED

        val pictures = HashMap<String, Bitmap?>()
        // Prefetch all avatars outside clearLock; never trigger a blocking network fetch inside clearLock on a failed lookup.
        pictures.putAll(Looks.pictures(c, chat.pictures()))
        fun picture(src: String?): Bitmap? = src?.let { pictures[it] }

        return synchronized(clearLock) {
            if (!keep && startGen != null && (clearGen[conv] ?: 0L) != startGen) return@synchronized PostResult.SUPPRESSED
            val clearedUpTo = if (keep) null else loadCleared(c).through(conv, d.optLong("revision"))
            val lines = filterUnreadLines(chat.lines, hasExplicitTs, clearedUpTo, keep)
            if (lines.isEmpty()) return@synchronized PostResult.SUPPRESSED
            val latestTs = if (lines.size == chat.lines.size) explicitNewest else lines.maxOf { it.ts }
            if (d.optLong("soundUntil", Long.MAX_VALUE) <= System.currentTimeMillis()) d.put("alert", false)
            val active = displays(c, conv)
            val now = SystemClock.elapsedRealtime()
            val sound = posted.sound(conv, tier == "push" && d.optBoolean("alert", true), Notifications.soundRevision(d), active, now, heard(c)[conv] ?: 0L)
            val alert = sound.alert
            if (!keep && posted.newer(conv, latestTs, active, now, alert)) return@synchronized PostResult.DROPPED
            if (!alert) d.put("alert", false)

            val people = LinkedHashMap<String, Person>()
            fun person(l: Notifications.Line): Person = people.getOrPut(l.key) {
                Person.Builder().setName(l.author).setKey(l.key).apply {
                    picture(chat.iconOf(l.key))?.let { setIcon(Icon.createWithBitmap(Looks.round(it))) }
                }.build()
            }
            val me = Person.Builder().setName("You").setKey("self").build()
            val style = Notification.MessagingStyle(me).setConversationTitle(if (chat.group) chat.name else null).setGroupConversation(chat.group)
            for (l in lines) style.addMessage(Notification.MessagingStyle.Message(l.body, l.ts, person(l)))

            val last = lines.last()
            val pic = chat.icon().firstNotNullOfOrNull { picture(it) }
            ConversationShortcuts.forNotification(c, conv, chat.name, Looks.adaptive(pic, chat.name), people.values.toList())
            // A chat shows once: its row on the list goes.
            unlist(c, conv)

            val (small, color) = Looks.badge(c, d.optString("network"))
            val sid = Notifications.shortcutId(conv)
            val marks = marksOf(d, tier)
            val level = marks?.level
            val shade = if (level != null) level == Level.SILENT else tier == "quiet"
            val b = Notification.Builder(c, level?.channel ?: if (shade) NotificationChannels.QUIET else NotificationChannels.MESSAGES)
                .setSmallIcon(small)
                .setColor(color)
                .setContentTitle(chat.name)
                .setContentText(chat.text(last))
                .setStyle(style)
                .setShortcutId(sid)
                .setLocusId(LocusId(sid))
                .setCategory(Notification.CATEGORY_MESSAGE)
                .setWhen(last.ts)
                .setShowWhen(true)
                .setContentIntent(Notifications.open(c, hash, conv.hashCode()))
                .setAutoCancel(true)
                // A burst updates the text without sounding again.
                .setOnlyAlertOnce(!alert)
                // Only Silent folds into the shared bundle. A group per chat avoids Android's automatic grouping.
                .setGroup(if (shade) SHADE_GROUP else sid)
            // Not even a new one may sound: a notification in a group that leaves alerting to the group's summary is
            // muted, and neither summary ever alerts. setSilent (Android 12+) does exactly this; this also works on 10 and 11.
            if (!alert) b.setGroupAlertBehavior(Notification.GROUP_ALERT_SUMMARY)
            b.addExtras(
                Bundle().apply {
                    latestTs?.let {
                        putLong(TS, it)
                        if (!keep) putLong(BASE_TS, it)
                    }
                    putBoolean(ALERT, alert)
                    putLong(REVISION, d.optLong("revision"))
                    putLong(SOUND_REVISION, sound.revision)
                    putBoolean(KEEP, keep)
                },
            )
            attachActions(c, b, conv, nid, device, marks, canReply, replyTo, list = false, seen = Notifications.seenMessageId(d), shade = shade)
            nm(c).notify(conv, ID, b.build())
            remember(c, conv, latestTs, sound)
            foldShade(c, added = conv.takeIf { shade }, removed = conv.takeUnless { shade }, title = chat.name)
            PostResult.SHOWN
        }
    }

    /** An update may neither create a row nor change which alert a tap or its buttons refer to. */
    internal fun acceptsRefresh(base: Long, current: Long, d: JSONObject): Boolean =
        base > 0 && d.optLong("refreshOf") == base && d.optLong("ts") > current && !d.optBoolean("alert", true)

    fun refresh(c: Context, d: JSONObject): Boolean = synchronized(clearLock) {
        val tag = d.optString("conversationId")
        if (tag.isEmpty() || MainActivity.resumed != null) return false
        val manager = nm(c)
        val n = manager.activeNotifications.firstOrNull { it.tag == tag && it.id == ID }?.notification ?: return false
        if (!acceptsRefresh(n.extras.getLong(BASE_TS), n.extras.getLong(TS), d) ||
            newerShowing(c, tag, d.optLong("ts"), alert = false)) return false
        val b = Notification.Builder.recoverBuilder(c, n)
        val old = b.style as? Notification.MessagingStyle ?: return false
        val lines = filterUnreadLines(Notifications.Chat(d).lines, true, loadCleared(c).through(tag, d.optLong("revision")), false)
        val last = lines.lastOrNull() ?: return false
        if (last.ts != d.optLong("ts") || old.messages.lastOrNull()?.senderPerson == null) return false
        val people = old.messages.mapNotNull { it.senderPerson }.associateBy { it.key }
        val style = Notification.MessagingStyle(old.user).setConversationTitle(old.conversationTitle).setGroupConversation(old.isGroupConversation)
        for (line in lines) {
            val author = people[line.key] ?: Person.Builder().setName(line.author).setKey(line.key).build()
            style.addMessage(Notification.MessagingStyle.Message(line.body, line.ts, author))
        }
        val sound = posted.sound(tag, false, 0L, displays(c, tag), SystemClock.elapsedRealtime(), heard(c)[tag] ?: 0L)
        b.setStyle(style).setWhen(last.ts).setOnlyAlertOnce(true).setGroupAlertBehavior(Notification.GROUP_ALERT_SUMMARY)
            .setContentText(if (old.isGroupConversation) "${last.author}: ${last.body}" else last.body)
            .addExtras(Bundle().apply { putLong(TS, last.ts); putBoolean(ALERT, false); putLong(SOUND_REVISION, sound.revision) })
        // Keep the original reply target and feedback. Advance only the last line the user could see.
        n.extras.getBundle(REPLY_ARGS)?.let { args ->
            Notifications.seenMessageId(d)?.let { seen -> replyIntent(c, tag, args, seen) }
        }
        manager.notify(tag, ID, b.build())
        remember(c, tag, last.ts, sound)
        true
    }

    /**
     * The Silent conversations' summary, which folds them into one row of the shade: how many chats, and their names.
     * It never sounds. Cancelling a summary cancels its children, so it goes only once none is left.
     */
    private fun foldShade(c: Context, added: String? = null, removed: String? = null, title: CharSequence? = null) {
        synchronized(changes) {
            val active = LinkedHashMap<String, CharSequence>()
            for (s in nm(c).activeNotifications) {
                val n = s.notification
                if (s.id != ID || n.group != SHADE_GROUP || n.flags and Notification.FLAG_GROUP_SUMMARY != 0) continue
                active[s.tag ?: continue] = n.extras.getCharSequence(Notification.EXTRA_TITLE) ?: ""
            }
            val titles = mergeShade(active, shadeChanges, SystemClock.elapsedRealtime(), added, removed, title)
            if (titles.isEmpty()) {
                if (removed != null) nm(c).cancel(SHADE_GROUP, ID)
                return
            }
            val inbox = Notification.InboxStyle()
            titles.values.take(6).forEach { inbox.addLine(it) }
            if (titles.size > 6) inbox.setSummaryText("+${titles.size - 6} more")
            val b = Notification.Builder(c, NotificationChannels.QUIET)
                .setSmallIcon(R.drawable.ic_notification)
                .setColor(c.getColor(R.color.accent))
                .setContentTitle(if (titles.size == 1) "1 chat" else "${titles.size} chats")
                .setContentText(titles.values.joinToString(", "))
                .setStyle(inbox)
                .setContentIntent(Notifications.open(c, "/inbox", SHADE_GROUP.hashCode()))
                .setAutoCancel(true)
                .setGroup(SHADE_GROUP)
                .setGroupSummary(true)
                .setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN)
                .setOnlyAlertOnce(true)
            nm(c).notify(SHADE_GROUP, ID, b.build())
        }
    }

    /**
     * A chat's row on the ranked list (a request's too): a plain notification, not a conversation's, so it stays out
     * of Android's Conversations section, in one bundle with the other rows. Android orders the bundle by the sort
     * key. False when the row is not shown, because the list is full of rows that come before it.
     */
    fun listRow(
        c: Context,
        key: String,
        d: JSONObject,
        hash: String?,
        nid: String?,
        device: String?,
        marks: Notifications.Marks?,
        startGen: Long? = null,
    ): PostResult {
        val chat = Notifications.Chat(d)
        val keep = d.optBoolean("keep")
        val explicitNewest = newest(d)
        val hasExplicitTs = explicitNewest != null
        val earlySuppressed = synchronized(clearLock) {
            if (keep) false
            else if (startGen != null && (clearGen[key] ?: 0L) != startGen) true
            else filterUnreadLines(chat.lines, hasExplicitTs, loadCleared(c).through(key, d.optLong("revision")), keep = false).isEmpty()
        }
        if (earlySuppressed) return PostResult.SUPPRESSED

        val pic = chat.icon().firstNotNullOfOrNull { runCatching { Looks.picture(c, it) }.getOrNull() }
        val tag = "list:$key"
        val importance = d.optDouble("importance", 0.5).let { if (it.isNaN()) 0.5 else it }
        val (small, color) = Looks.badge(c, d.optString("network"))
        val large = Looks.row(c, d.optString("network"), pic, chat.name)

        return synchronized(clearLock) {
            if (!keep && startGen != null && (clearGen[key] ?: 0L) != startGen) return@synchronized PostResult.SUPPRESSED
            val clearedUpTo = if (keep) null else loadCleared(c).through(key, d.optLong("revision"))
            val lines = filterUnreadLines(chat.lines, hasExplicitTs, clearedUpTo, keep)
            if (lines.isEmpty()) return@synchronized PostResult.SUPPRESSED
            val latestTs = if (lines.size == chat.lines.size) explicitNewest else lines.maxOf { it.ts }
            if (newerShowing(c, key, latestTs, alert = false)) return@synchronized PostResult.DROPPED

            val last = lines.last()
            val text = chat.text(last)
            val row = Row(
                SpannableStringBuilder(chat.name).apply {
                    setSpan(StyleSpan(Typeface.BOLD), 0, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    append("  ").append(text)
                },
                sortKey(importance, last.ts),
            )
            val b = Notification.Builder(c, NotificationChannels.LIST)
                .setSmallIcon(small)
                .setColor(color)
                .setContentTitle(chat.name)
                .setContentText(text)
                .setWhen(last.ts)
                .setShowWhen(true)
                .setAutoCancel(true)
                .setGroup(LIST_GROUP)
                .setSortKey(row.sort)
                .setOnlyAlertOnce(true)
                .addExtras(
                    Bundle().apply {
                        putLong(REVISION, d.optLong("revision"))
                        putCharSequence(LINE, row.line)
                        putCharSequenceArray(LINES, lines.map { chat.text(it) }.toTypedArray())
                        putLongArray(LINE_TS, lines.map { it.ts }.toLongArray())
                    },
                )
            // Several messages are a line each; one is shown whole.
            if (lines.size > 1) b.setStyle(Notification.InboxStyle().also { s -> lines.forEach { s.addLine(chat.text(it)) } })
            else b.setStyle(Notification.BigTextStyle().bigText(text))
            large?.let { b.setLargeIcon(Icon.createWithBitmap(it)) }
            val shown = synchronized(changes) {
                val rows = listing(c).rows
                rows[tag] = row
                // The list is full: the rows that come last go, and a new one that would be last is not shown at all.
                val over = rows.entries.sortedBy { it.value.sort }.drop(LIST_MAX).map { it.key }
                for (t in over) {
                    rows.remove(t)
                    nm(c).cancel(t, ID)
                    note(t, null)
                }
                val kept = tag !in over
                if (kept) {
                    // A chat shows once: its conversation notification goes.
                    val inShade = shadeChanges[key]?.first != null ||
                        nm(c).activeNotifications.any { it.tag == key && it.id == ID && it.notification.group == SHADE_GROUP }
                    nm(c).cancel(key, ID)
                    if (inShade) foldShade(c, removed = key)
                    b.setContentIntent(Notifications.open(c, hash, tag.hashCode()))
                    attachActions(c, b, tag, nid, device, marks, false, null, list = true)
                    nm(c).notify(tag, ID, b.build())
                    posted.record(key, latestTs, SystemClock.elapsedRealtime())
                    note(tag, row)
                }
                summarize(c, rows)
                kept
            }
            if (shown) PostResult.SHOWN else PostResult.DROPPED
        }
    }

    private fun note(tag: String, row: Row?) {
        changes[tag] = Change(row, SystemClock.elapsedRealtime())
    }

    /**
     * The list now showing. The system adds and removes notifications asynchronously, so for a few seconds what this
     * app itself posted or cancelled is taken from its own note of it, not from the system's list.
     */
    private fun listing(c: Context): Listing {
        val rows = HashMap<String, Row>()
        var count = 0
        for (s in nm(c).activeNotifications) {
            val n = s.notification
            if (s.id != ID || n.group != LIST_GROUP) continue
            if (n.flags and Notification.FLAG_GROUP_SUMMARY != 0) count = n.extras.getInt(COUNT)
            else rows[s.tag ?: continue] = Row(n.extras.getCharSequence(LINE) ?: continue, n.sortKey ?: continue)
        }
        val now = SystemClock.elapsedRealtime()
        changes.values.removeIf { now - it.at > SETTLE_MS }
        for ((tag, change) in changes) if (change.row != null) rows[tag] = change.row else rows.remove(tag)
        counted?.let { (rowsCount, at) -> if (now - at <= SETTLE_MS) count = rowsCount }
        return Listing(rows, count)
    }

    /**
     * The list's summary, which makes the rows one bundle: how many chats, and the first six in the bundle's order.
     * It never sounds. Cancelling a summary cancels its children, so it goes only once no row is left; with one row
     * the system shows that row alone.
     */
    private fun summarize(c: Context, rows: Map<String, Row>) {
        counted = rows.size to SystemClock.elapsedRealtime()
        if (rows.isEmpty()) return nm(c).cancel(LIST_GROUP, ID)
        val sorted = rows.values.sortedBy { it.sort }
        val inbox = Notification.InboxStyle()
        sorted.take(6).forEach { inbox.addLine(it.line) }
        if (sorted.size > 6) inbox.setSummaryText("+${sorted.size - 6} more")
        val b = Notification.Builder(c, NotificationChannels.LIST)
            .setSmallIcon(R.drawable.ic_notification)
            .setColor(c.getColor(R.color.accent))
            .setContentTitle(if (rows.size == 1) "1 chat" else "${rows.size} chats")
            .setContentText(sorted.first().line)
            .setStyle(inbox)
            .setContentIntent(Notifications.open(c, "/inbox", LIST_GROUP.hashCode()))
            .setAutoCancel(true)
            .setGroup(LIST_GROUP)
            .setGroupSummary(true)
            .setGroupAlertBehavior(Notification.GROUP_ALERT_CHILDREN)
            .setOnlyAlertOnce(true)
            .addExtras(Bundle().apply { putInt(COUNT, rows.size) })
        nm(c).notify(LIST_GROUP, ID, b.build())
    }

    /**
     * A chat's row leaves the list: the chat was read, or it now has a conversation notification, and a chat never
     * shows twice. The summary follows, also when the system closed the row itself (a tap does, without a word).
     */
    private fun unlist(c: Context, chat: String) = synchronized(changes) {
        val tag = "list:$chat"
        val list = listing(c)
        val had = list.rows.remove(tag) != null
        nm(c).cancel(tag, ID)
        if (had) note(tag, null)
        if (had || list.rows.size != list.count) summarize(c, list.rows)
    }

    /** A notification that is neither a conversation's nor a list row: a test, a reply that did not go. */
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
        marks: Notifications.Marks? = null,
        ts: Long? = null,
        keep: Boolean = false,
        channel: String? = null,
        startGen: Long? = null,
        payload: JSONObject? = null,
    ): PostResult {
        var sound = Notifications.Sound(!quiet, 0L)
        return postIfCurrent(
            cleared = { isCleared(ts, if (keep) null else loadCleared(c).through(tag, payload?.optLong("revision") ?: 0L), keep, startGen, clearGen[tag] ?: 0L) },
            stale = {
                if (payload != null) {
                    val active = displays(c, tag)
                    val now = SystemClock.elapsedRealtime()
                    val fresh = payload.optLong("soundUntil", Long.MAX_VALUE) > System.currentTimeMillis()
                    sound = posted.sound(tag, !quiet && fresh, Notifications.soundRevision(payload), active, now, heard(c)[tag] ?: 0L)
                    !keep && posted.newer(tag, ts, active, now, sound.alert)
                } else !keep && newerShowing(c, tag, ts, !quiet)
            },
        ) {
            // A newer notice can carry a Sound already heard. Keep its text and post on the quiet channel.
            if (!sound.alert) payload?.put("alert", false)
            val b = Notification.Builder(c, channel ?: if (sound.alert) NotificationChannels.MESSAGES else NotificationChannels.QUIET)
                .setSmallIcon(look?.small ?: R.drawable.ic_notification)
                .setColor(look?.color ?: c.getColor(R.color.accent))
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(Notification.BigTextStyle().bigText(body))
                .setCategory(Notification.CATEGORY_MESSAGE)
                .setAutoCancel(!sticky)
                .addExtras(
                    Bundle().apply {
                        ts?.let { putLong(TS, it) }
                        putBoolean(ALERT, sound.alert)
                        putLong(REVISION, payload?.optLong("revision") ?: 0L)
                        putLong(SOUND_REVISION, sound.revision)
                        putBoolean(KEEP, keep)
                    },
                )
            look?.large?.let { b.setLargeIcon(Icon.createWithBitmap(it)) }
            b.setContentIntent(Notifications.open(c, hash, tag.hashCode()))
            attachActions(c, b, tag, nid, device, marks, false, null, list = false)
            nm(c).notify(tag, ID, b.build())
            remember(c, tag, ts, sound)
        }
    }

    /** FLAG_UPDATE_CURRENT mutates the visible row's actions even when the new notification never posts. */
    internal fun postIfCurrent(cleared: () -> Boolean, stale: () -> Boolean, post: () -> Unit): PostResult =
        synchronized(clearLock) {
            if (cleared()) return@synchronized PostResult.SUPPRESSED
            if (stale()) return@synchronized PostResult.DROPPED
            post()
            PostResult.SHOWN
        }

    /** FLAG_UPDATE_CURRENT also updates the existing Reply action on a recovered builder. */
    private fun replyIntent(c: Context, tag: String, args: Bundle, seen: String?): PendingIntent {
        val intent = Intent(c, ReplyReceiver::class.java).putExtras(args)
            .putExtra("conversation", tag).putExtra("seen", seen)
        // Mutable so Android can insert the typed text.
        return PendingIntent.getBroadcast(c, tag.hashCode(), intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE)
    }

    /** The delete intent, Reply and the marks. */
    private fun attachActions(
        c: Context,
        b: Notification.Builder,
        tag: String,
        nid: String?,
        device: String?,
        marks: Notifications.Marks?,
        canReply: Boolean,
        replyTo: String?,
        list: Boolean,
        seen: String? = null,
        shade: Boolean = false,
    ) {
        // A swipe is reported, and a list row's or quiet shade row's also brings its summary up to date.
        if (nid != null || list || shade) {
            val gone = Intent(c, DismissReceiver::class.java)
                .putExtra("nid", nid)
                .putExtra("device", device)
                .putExtra("tag", if (list || shade) tag else null)
                .putExtra("shade", shade)
            b.setDeleteIntent(PendingIntent.getBroadcast(c, tag.hashCode(), gone, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
        } else b.setDeleteIntent(null)
        if (canReply) {
            val args = Bundle().apply {
                putString("replyTo", replyTo)
                putString("nid", nid)
                putString("device", device)
            }
            b.addExtras(Bundle().apply { putBundle(REPLY_ARGS, args) })
            val pi = replyIntent(c, tag, args, seen)
            b.addAction(
                Notification.Action.Builder(null, "Reply", pi)
                    .addRemoteInput(RemoteInput.Builder(Notifications.REPLY).setLabel("Message").build())
                    .build(),
            )
        }
        // Each version of the row has its own immutable actions. A delayed tap cannot target a replacement.
        val token = marks?.level?.let {
            val key = UUID.randomUUID().toString()
            b.setSubText(it.label)
                .addExtras(Bundle().apply { putString(FEEDBACK, key) })
            key
        }
        marks?.offered?.forEach { mark ->
            val intent = Intent(c, VoteReceiver::class.java)
                .putExtra("message", marks.messageId)
                .putExtra("mark", mark.id)
                .putExtra("mail", marks.mail)
                .putExtra("tag", tag)
            if (token != null) {
                intent.action = token
                intent.putExtra("original", marks.original?.id).putExtra("level", marks.level?.id)
                    .putExtra("previous", marks.previous).putExtra("nid", nid).putExtra("device", device)
            }
            val pi = PendingIntent.getBroadcast(c, tag.hashCode() * 31 + mark.ordinal + 1, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            b.addAction(Notification.Action.Builder(null, marks.label(mark), pi).build())
        }
    }

    fun feedbackRow(c: Context, tag: String, token: String) =
        nm(c).activeNotifications.firstOrNull { it.tag == tag && it.id == ID && it.notification.extras.getString(FEEDBACK) == token }?.notification

    /** Apply a saved correction to the same active row, preserving its Reply, tap target and any refreshed lines. */
    fun move(c: Context, tag: String, token: String, marks: Notifications.Marks, nid: String?, device: String?) = synchronized(clearLock) {
        val n = feedbackRow(c, tag, token) ?: return@synchronized
        val target = marks.level ?: return@synchronized
        val channel = target.channel ?: return@synchronized cancel(c, tag)
        val shade = target == Level.SILENT
        val b = Notification.Builder.recoverBuilder(c, n)
            .setChannelId(channel)
            .setGroup(if (shade) SHADE_GROUP else Notifications.shortcutId(tag))
            .setOnlyAlertOnce(true)
            .setGroupAlertBehavior(Notification.GROUP_ALERT_SUMMARY)
            .setActions(*n.actions.orEmpty().filter { !it.remoteInputs.isNullOrEmpty() }.toTypedArray())
        attachActions(c, b, tag, nid, device, marks, false, null, list = false, shade = shade)
        nm(c).notify(tag, ID, b.build())
        foldShade(c, added = tag.takeIf { shade }, removed = tag.takeUnless { shade }, title = n.extras.getCharSequence(Notification.EXTRA_TITLE))
    }

    /**
     * After a reply from the shade, the conversation stays, with what you wrote as its newest message, quietly. The
     * system keeps the notification's messages in it, so they come back from the one showing.
     */
    fun replied(c: Context, conv: String, text: String) {
        c.getSystemService(ShortcutManager::class.java)?.reportShortcutUsed(Notifications.shortcutId(conv))
        val n = nm(c).activeNotifications.firstOrNull { it.tag == conv && it.id == ID }?.notification ?: return
        val b = Notification.Builder.recoverBuilder(c, n)
        val style = b.style as? Notification.MessagingStyle ?: return clear(c, conv)
        style.addMessage(Notification.MessagingStyle.Message(text, System.currentTimeMillis(), null as Person?))
        b.setOnlyAlertOnce(true).setGroupAlertBehavior(Notification.GROUP_ALERT_SUMMARY).setWhen(System.currentTimeMillis())
        nm(c).notify(conv, ID, b.build())
    }

    /**
     * The hub took a mark that leaves its row there: the row stays as it was, quietly, without that button, which
     * shows the mark went and keeps it from going twice.
     */
    fun marked(c: Context, tag: String, mark: Notifications.Mark) {
        val n = nm(c).activeNotifications.firstOrNull { it.tag == tag && it.id == ID }?.notification ?: return
        val b = Notification.Builder.recoverBuilder(c, n)
        b.setActions(*n.actions.orEmpty().filter { it.title?.toString() != mark.label }.toTypedArray())
        b.setOnlyAlertOnce(true).setGroupAlertBehavior(Notification.GROUP_ALERT_SUMMARY)
        nm(c).notify(tag, ID, b.build())
    }

    /**
     * A chat read here or elsewhere: its notification goes, whichever of the two it has, and the list's summary is
     * brought up to date. With `upTo` (a clear push: where it was read, in the hub's time) only the lines at or
     * before it go: one newer that came after the read stays, and so does the notification while any is left. A
     * reminder or the quiet hours' summary (`keep`) stays whatever was read.
     */
    fun clear(c: Context, chat: String, upTo: Long? = null, revision: Long = 0L) {
        if (chat.startsWith("call:")) {
            synchronized(rings) {
                val prefs = stopped(c)
                val tags = prefs.getString("tags", "").orEmpty().split('\n')
                if (chat !in tags) prefs.edit().putString("tags", (tags.takeLast(63) + chat).joinToString("\n")).apply()
                nm(c).cancel(chat, ID)
            }
            return
        }
        synchronized(clearLock) {
            noteCleared(c, chat, upTo, revision)
            fun newer(n: Notification) = upTo != null && newerThanClear(n.extras.getLong(REVISION), revision)
            val active = nm(c).activeNotifications
            val shown = active.firstOrNull { it.tag == chat && it.id == ID }?.notification
            val keptShown = shown != null && (shown.extras.getBoolean(KEEP) || newer(shown) || trim(c, chat, shown, upTo))
            if (!keptShown) {
                nm(c).cancel(chat, ID)
                if (shown?.group == SHADE_GROUP || synchronized(changes) { shadeChanges[chat]?.first != null }) foldShade(c, removed = chat)
            }
            val row = active.firstOrNull { it.tag == "list:$chat" && it.id == ID }?.notification
            val keptRow = row != null && (newer(row) || trimRow(c, "list:$chat", row, upTo))
            if (!keptRow) unlist(c, chat)
            if (!keptShown && !keptRow) posted.record(chat, null, 0L)
        }
    }

    /**
     * A conversation notification read up to `upTo`: its messages at or before it go, quietly. False when nothing
     * newer from anyone but you is left, and it should go; true when it stays. One that is not a conversation's (a
     * notice) stays only when it shows something newer, by its `ts`.
     */
    private fun trim(c: Context, tag: String, n: Notification, upTo: Long?): Boolean {
        if (upTo == null) return false
        val b = Notification.Builder.recoverBuilder(c, n)
        val style = b.style as? Notification.MessagingStyle ?: return n.extras.containsKey(TS) && n.extras.getLong(TS) > upTo
        val all = style.messages
        val left = unreadAfter(LongArray(all.size) { all[it].timestamp }, upTo).map { all[it] }
        // What you wrote from the shade is no reason to keep it.
        val last = left.lastOrNull { it.senderPerson != null } ?: return false
        if (left.size == all.size) return true
        val s = Notification.MessagingStyle(style.user).setConversationTitle(style.conversationTitle).setGroupConversation(style.isGroupConversation)
        left.forEach { s.addMessage(it) }
        b.setStyle(s)
            .setContentText(if (style.isGroupConversation) "${last.senderPerson?.name}: ${last.text}" else last.text)
            .setWhen(last.timestamp)
            .setOnlyAlertOnce(true)
            .setGroupAlertBehavior(Notification.GROUP_ALERT_SUMMARY)
        nm(c).notify(tag, ID, b.build())
        return true
    }

    /**
     * A list row read up to `upTo`: its lines at or before it go. False when none is left, and the row should leave
     * the list; true when it stays. A row posted before its lines' times were kept stays only when its newest line,
     * its `when`, is newer. The row's line in the summary is its newest, which stays, so the summary needs nothing.
     */
    private fun trimRow(c: Context, tag: String, n: Notification, upTo: Long?): Boolean {
        if (upTo == null) return false
        val ts = n.extras.getLongArray(LINE_TS) ?: return n.`when` > upTo
        val texts = n.extras.getCharSequenceArray(LINES)?.takeIf { it.size == ts.size } ?: return n.`when` > upTo
        val left = unreadAfter(ts, upTo)
        if (left.isEmpty()) return false
        if (left.size == ts.size) return true
        val lines = left.map { texts[it] }
        val b = Notification.Builder.recoverBuilder(c, n)
            .setContentText(lines.last())
            .setWhen(left.maxOf { ts[it] })
            .setOnlyAlertOnce(true)
        if (lines.size > 1) b.setStyle(Notification.InboxStyle().also { s -> lines.forEach { s.addLine(it) } })
        else b.setStyle(Notification.BigTextStyle().bigText(lines.single()))
        b.extras.putCharSequenceArray(LINES, lines.toTypedArray())
        b.extras.putLongArray(LINE_TS, left.map { ts[it] }.toLongArray())
        synchronized(changes) { nm(c).notify(tag, ID, b.build()) }
        return true
    }

    /**
     * A call ringing you: on the lock screen, ringing and vibrating until it is answered, declined, or the hub takes it
     * back (`clear` with its tag: it stopped ringing for you anywhere). Answer opens the app, which joins the call
     * (MainActivity EXTRA_ANSWER); Decline is the network's own, through the hub (RingReceiver). With full-screen
     * intents allowed it is Android's call notification (CallStyle), whose full-screen intent opens the chat, where
     * the ring card is; without them a plain one with the same buttons, since CallStyle needs one.
     */
    fun ring(c: Context, d: JSONObject, call: JSONObject): Boolean {
        val id = call.optString("id")
        val tag = call.optString("tag").ifEmpty { "call:$id" }
        val conv = d.optString("conversationId").ifEmpty { null }
        val account = call.optString("accountId").ifEmpty { null }
        val title = d.optString("title", "Incoming call")
        val body = d.optString("body")
        val chat = conv?.let { "/inbox/c/$it" }
        val look = Looks.of(c, d.optString("network"), d.optString("icon").ifEmpty { null }, title)
        val (small, color) = Looks.badge(c, d.optString("network"))
        val decline = if (call.optBoolean("canDecline") && conv != null) {
            val i = Intent(c, RingReceiver::class.java).putExtra("call", id).putExtra("tag", tag)
            PendingIntent.getBroadcast(c, tag.hashCode() * 31 + 1, i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        } else null
        // A hub from before the ring said its account leaves it out: the page finds it by the call's id.
        val answer = if (call.optBoolean("canAnswer") && conv != null) {
            val i = Intent(c, MainActivity::class.java).setAction("answer:$id").putExtra(MainActivity.EXTRA_HASH, chat)
                .putExtra(MainActivity.EXTRA_ANSWER, JSONObject().put("call", id).put("tag", tag).put("conversationId", conv).put("accountId", account ?: "").toString())
            PendingIntent.getActivity(c, tag.hashCode() * 31 + 2, i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        } else null
        val open = Notifications.open(c, chat, tag.hashCode())
        val b = Notification.Builder(c, NotificationChannels.RINGS)
            .setSmallIcon(small)
            .setColor(color)
            .setContentTitle(title)
            .setContentText(body)
            .setCategory(Notification.CATEGORY_CALL)
            .setContentIntent(open)
            .setOngoing(true)
            .setAutoCancel(false)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            // The hub ends a ring left hanging this long as missed (RING.maxMs); the phone stops with it, offline too.
            .setTimeoutAfter(3 * 60_000L)
        look?.large?.let { b.setLargeIcon(Icon.createWithBitmap(it)) }
        val fullScreen = Build.VERSION.SDK_INT < 34 || nm(c).canUseFullScreenIntent()
        if (Build.VERSION.SDK_INT >= 31 && fullScreen && decline != null && answer != null) {
            val who = Person.Builder().setName(title.removeSuffix(" is calling")).setImportant(true)
            look?.large?.let { who.setIcon(Icon.createWithBitmap(it)) }
            b.setStyle(Notification.CallStyle.forIncomingCall(who.build(), decline, answer)).setFullScreenIntent(open, true)
        } else {
            if (fullScreen) b.setFullScreenIntent(open, true)
            decline?.let { b.addAction(Notification.Action.Builder(null, "Decline", it).build()) }
            answer?.let { b.addAction(Notification.Action.Builder(null, "Answer", it).build()) }
        }
        val n = b.build()
        // Rings again and again, as a phone call does, until it is cancelled.
        n.flags = n.flags or Notification.FLAG_INSISTENT
        synchronized(rings) {
            if (tag in stopped(c).getString("tags", "").orEmpty().split('\n')) return false
            nm(c).notify(tag, ID, n)
            return true
        }
    }

    /** One notification closed by its own button. */
    fun cancel(c: Context, tag: String) {
        val inShade = nm(c).activeNotifications.any { it.tag == tag && it.id == ID && it.notification.group == SHADE_GROUP } ||
            synchronized(changes) { shadeChanges[tag]?.first != null }
        nm(c).cancel(tag, ID)
        dismissed(c, tag, shade = inShade)
    }

    /** A notification is gone. When it was a list row or a quiet shade row, its summary follows. */
    fun dismissed(c: Context, tag: String, shade: Boolean = false) {
        synchronized(clearLock) { posted.record(tag.removePrefix("list:"), null, 0L) }
        if (shade) return foldShade(c, removed = tag)
        if (!tag.startsWith("list:")) return
        synchronized(changes) {
            note(tag, null)
            summarize(c, listing(c).rows)
        }
    }
}
