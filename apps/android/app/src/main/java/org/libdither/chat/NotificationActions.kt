package org.libdither.chat

import android.app.RemoteInput
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import org.libdither.chat.Notifications.Level
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ExecutorService
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

/**
 * Notification interaction helpers (bounded receiver pool, path encoding, activity outcome reporting)
 * and the [BroadcastReceiver] implementations for shade actions (reply, decline, dismiss, vote).
 */
internal object NotificationActions {
    /** Total HTTP budget inside `BroadcastReceiver.goAsync()`, safely below Android's ~10s ANR cutoff. */
    const val RECEIVER_TIMEOUT_MS = 7_500

    /** Bounded executor for `BroadcastReceiver.goAsync()` calls so bursts never spawn unbounded threads. */
    private val receiverWork: ExecutorService by lazy {
        ThreadPoolExecutor(
            4,
            4,
            30L,
            TimeUnit.SECONDS,
            LinkedBlockingQueue(32),
            { r -> Thread(r, "dither-notify-rx") },
        ).apply { allowCoreThreadTimeOut(true) }
    }

    /** Runs [block] on [receiverWork] under a [BroadcastReceiver.goAsync] lease, guaranteeing `finish()`. */
    fun runAsync(receiver: BroadcastReceiver, block: () -> Unit) {
        val done = receiver.goAsync()
        try {
            receiverWork.execute {
                try {
                    block()
                } finally {
                    done.finish()
                }
            }
        } catch (_: RejectedExecutionException) {
            done.finish()
        }
    }

    /**
     * Validates and RFC 3986 percent-encodes a single URL path segment (`conv`, `call`, `message`) so crafted
     * push fields or intent extras cannot inject path separators, query strings, fragments, or `..` traversal.
     * Pure JVM (no Android `Uri` dependency) so unit tests exercise it directly.
     */
    fun encodePathSegment(raw: String?): String? {
        if (raw.isNullOrEmpty() || raw == "." || raw == "..") return null
        if (raw.any { it.code < 0x20 || it.code == 0x7F }) return null
        val bytes = raw.toByteArray(Charsets.UTF_8)
        val out = StringBuilder(bytes.size)
        val hex = "0123456789ABCDEF"
        for (b in bytes) {
            val c = b.toInt() and 0xFF
            val unreserved = (c in 'A'.code..'Z'.code) || (c in 'a'.code..'z'.code) || (c in '0'.code..'9'.code) ||
                c == '-'.code || c == '_'.code || c == '.'.code || c == '~'.code
            if (unreserved) out.append(c.toChar())
            else out.append('%').append(hex[c ushr 4]).append(hex[c and 0x0F])
        }
        return out.toString()
    }

    fun replyPath(conv: String?): String? = encodePathSegment(conv)?.let { "/api/conversations/$it/send" }

    fun declinePath(call: String?): String? = encodePathSegment(call)?.let { "/api/calls/$it/decline" }

    /**
     * What became of a notification, for the hub's activity log: its id and this push registration, never its content.
     * Android says when one is swiped away (the delete intent), which browsers mostly do not.
     */
    fun outcome(c: Context, nid: String?, device: String?, event: String, seen: JSONObject? = null) {
        if (nid == null) return
        val app = c.applicationContext
        val e = JSONObject().put("id", nid).put("device", device ?: "").put("event", event).put("at", System.currentTimeMillis())
        if (seen != null) e.put("seen", seen)
        Thread { runCatching { Hub.request(app, "POST", "/api/activity/notifications", JSONObject().put("events", JSONArray().put(e))) } }.start()
    }
}

/**
 * A reply typed into a notification goes through the hub's ordinary send, which decides whether it may go out at
 * all, as sw.js does in a browser. It names the message it answers, so the hub holds it if more came into the chat
 * since (docs/sync.md "The send queue"). Sent, it joins the conversation's notification; held or failed, what was
 * typed stays readable in the notification.
 */
class ReplyReceiver : BroadcastReceiver() {
    override fun onReceive(c: Context, intent: Intent) {
        val conv = intent.getStringExtra("conversation") ?: return
        val encodedConv = Notifications.encodePathSegment(conv) ?: return
        val path = Notifications.replyPath(conv) ?: return
        val text = RemoteInput.getResultsFromIntent(intent)?.getCharSequence(Notifications.REPLY)?.toString()?.trim().orEmpty()
        if (text.isEmpty()) return
        val replyTo = intent.getStringExtra("replyTo")
        val seen = intent.getStringExtra("seen")
        val nid = intent.getStringExtra("nid")
        val device = intent.getStringExtra("device")
        val app = c.applicationContext
        Notifications.runAsync(this) {
            val body = JSONObject().put("body", text)
            if (replyTo != null) body.put("replyTo", replyTo)
            seen?.let { body.put("seenUpTo", JSONObject().put("id", it)) }
            val (code, res) = runCatching {
                Hub.request(app, "POST", path, body, timeoutMs = Notifications.RECEIVER_TIMEOUT_MS, capTotal = true)
            }.getOrElse { 0 to "" }
            // 202: the hub has it and it waits for you, held itself or behind an earlier send of the chat that is.
            if (code == 202) {
                val held = runCatching { JSONObject(res).optJSONObject("row") }.getOrNull()
                Notifications.outcome(app, nid, device, "replied")
                val n = held?.optJSONObject("hold")?.optInt("count") ?: 0
                val why = if (held?.optString("state") == "held") "$n new message${if (n == 1) "" else "s"} came in" else "It waits behind an earlier message of yours that is held or may not have gone out"
                Notifications.post(app, conv, "Reply waiting", "$why. Open the chat to send it, edit it or cancel it. You wrote: $text".take(1000), "/inbox/c/$encodedConv", sticky = true, keep = true)
            } else if (code in 200..299) {
                Notifications.outcome(app, nid, device, "replied")
                Notifications.replied(app, conv, text)
            } else {
                val why = if (code == 0) "Could not reach the hub" else Hub.errorOf(res).ifEmpty { "The hub answered $code" }
                Notifications.post(app, conv, "Reply not sent", "$why. You wrote: $text".take(1000), "/inbox/c/$encodedConv", sticky = true, keep = true)
            }
        }
    }
}

/** Decline from a ring's notification: the network's own decline, through the hub, which stops it on every device. */
class RingReceiver : BroadcastReceiver() {
    override fun onReceive(c: Context, intent: Intent) {
        val call = intent.getStringExtra("call") ?: return
        val path = Notifications.declinePath(call) ?: return
        val tag = intent.getStringExtra("tag") ?: "call:$call"
        // Silent at once: the hub's answer can take a moment, and a ring that goes on after Decline is wrong.
        Notifications.cancel(c, tag)
        val app = c.applicationContext
        Notifications.runAsync(this) {
            val (code, res) = runCatching {
                Hub.request(app, "POST", path, JSONObject(), timeoutMs = Notifications.RECEIVER_TIMEOUT_MS, capTotal = true)
            }.getOrElse { 0 to "" }
            if (code !in 200..299) {
                val why = if (code == 0) "Could not reach the hub" else Hub.errorOf(res).ifEmpty { "The hub answered $code" }
                Notifications.post(app, tag, "Call not declined", "$why. It may still be ringing on your other devices.", null)
            }
        }
    }
}

/** A notification swiped away. Tapping one does not come here: auto-cancel on a tap is not a dismissal. */
class DismissReceiver : BroadcastReceiver() {
    override fun onReceive(c: Context, intent: Intent) {
        Notifications.outcome(c, intent.getStringExtra("nid"), intent.getStringExtra("device"), "dismissed")
        intent.getStringExtra("tag")?.let { Notifications.dismissed(c, it, shade = intent.getBooleanExtra("shade", false)) }
    }
}

/** A chat moves only after the hub saves the level. Older actions and non-chat marks keep their own behavior. */
class VoteReceiver : BroadcastReceiver() {
    companion object {
        private val moving = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()
    }

    override fun onReceive(c: Context, intent: Intent) {
        val message = intent.getStringExtra("message") ?: return
        val mark = Notifications.Mark.of(intent.getStringExtra("mark")) ?: return
        val path = mark.path(message, intent.getBooleanExtra("mail", false)) ?: return
        val tag = intent.getStringExtra("tag")
        val app = c.applicationContext
        val token = intent.action
        if (token != null && tag != null) {
            val original = Level.entries.find { it.id == intent.getStringExtra("original") } ?: return
            val target = Level.entries.find { it.id == intent.getStringExtra("level") }?.step(mark) ?: return
            val body = mark.body(message).put("answer", target.id).put("original", original.id)
                .put("previous", intent.getStringExtra("previous"))
            Notifications.runAsync(this) {
                if (!moving.add(token)) return@runAsync
                try {
                    if (NotificationRender.feedbackRow(app, tag, token) == null) return@runAsync
                    val saved = runCatching {
                        val (code, text) = Hub.request(app, "POST", path, body, timeoutMs = Notifications.RECEIVER_TIMEOUT_MS, capTotal = true)
                        if (code in 200..299) JSONObject(text).getString("answerId") else null
                    }.getOrNull()
                    if (saved == null) {
                        Handler(Looper.getMainLooper()).post { Toast.makeText(app, "Could not save notification level", Toast.LENGTH_SHORT).show() }
                    } else {
                        val marks = target.marks(message, original, saved.takeUnless { target == original })
                        NotificationRender.move(app, tag, token, marks, intent.getStringExtra("nid"), intent.getStringExtra("device"))
                    }
                } finally {
                    moving.remove(token)
                }
            }
            return
        }
        if (mark.closes && tag != null) Notifications.cancel(c, tag)
        Notifications.runAsync(this) {
            val code = runCatching {
                Hub.request(app, "POST", path, mark.body(message), timeoutMs = Notifications.RECEIVER_TIMEOUT_MS, capTotal = true).first
            }.getOrDefault(0)
            if (code in 200..299 && !mark.closes && tag != null) Notifications.marked(app, tag, mark)
        }
    }
}
