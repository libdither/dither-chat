package org.libdither.chat

import android.app.Person
import android.content.Context
import android.content.Intent
import android.content.LocusId
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import android.os.Build
import org.json.JSONArray
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/** Shares and notifications use the same conversation ID, launcher intent, icon and usage history. */
internal object ConversationShortcuts {
    private const val TEXT = "org.libdither.chat.category.SHARE_TEXT"
    private const val FILES = "org.libdither.chat.category.SHARE_FILES"
    private val worker = Executors.newSingleThreadExecutor()
    private val generation = AtomicInteger()

    internal data class Target(val conv: String, val title: String, val avatar: String?, val files: Boolean) {
        val id get() = Notifications.shortcutId(conv)
    }

    internal fun targets(items: JSONArray, limit: Int): List<Target> = buildList {
        for (i in 0 until items.length()) {
            if (size >= limit) break
            val item = items.optJSONObject(i) ?: continue
            val conv = item.optString(BridgeField.CONVERSATION_ID)
            val title = item.optString(BridgeField.TITLE)
            if (conv.isBlank() || title.isBlank() || any { it.conv == conv }) continue
            add(Target(conv, title, item.optString("avatar").takeIf { it.startsWith("/") }, item.optBoolean(BridgeField.FILES)))
        }
    }

    private fun ShortcutInfo.shareable() = categories.orEmpty().any { it == TEXT || it == FILES }

    /** The activity is exported. An arbitrary extra is not a choice of a published share target. */
    fun selected(c: Context, id: String?): String? {
        if (id == null || !id.startsWith("conv:")) return null
        return runCatching {
            val sm = c.getSystemService(ShortcutManager::class.java) ?: return null
            sm.dynamicShortcuts.firstOrNull { it.id == id && it.shareable() }?.id?.removePrefix("conv:")
        }.getOrNull()
    }

    private fun shortcut(c: Context, conv: String, title: String, icon: Icon): ShortcutInfo.Builder {
        val sid = Notifications.shortcutId(conv)
        return ShortcutInfo.Builder(c, sid)
            .setShortLabel(title.take(25).ifEmpty { "Conversation" })
            .setLongLabel(title.ifEmpty { "Conversation" })
            .setIcon(icon)
            .setIntent(Intent(c, MainActivity::class.java).setAction(Intent.ACTION_VIEW).putExtra(MainActivity.EXTRA_HASH, "/inbox/c/$conv"))
            .setLocusId(LocusId(sid))
            .setLongLived(true)
    }

    /** A push can refresh a shortcut while the page is gone. Keep its sharing category and inbox rank. */
    @Synchronized
    fun forNotification(c: Context, conv: String, title: String, icon: Icon, people: List<Person>) {
        val sm = c.getSystemService(ShortcutManager::class.java) ?: return
        runCatching {
            val dynamic = sm.dynamicShortcuts
            val existing = dynamic.find { it.id == Notifications.shortcutId(conv) }
            val s = shortcut(c, conv, title, icon)
                .setPersons(people.toTypedArray())
                .setCategories(existing?.categories ?: setOf("org.libdither.chat.category.CONVERSATION"))
                .setRank(existing?.takeIf { it.shareable() }?.rank ?: dynamic.count { it.shareable() })
                .build()
            if (Build.VERSION.SDK_INT >= 30) sm.pushDynamicShortcut(s)
            else sm.addDynamicShortcuts(listOf(s))
        }
    }

    /** Fetch avatars off the UI thread. A newer sync or sign-out supersedes even an in-flight fetch. */
    fun sync(context: Context, items: JSONArray) {
        val c = context.applicationContext
        val version = generation.incrementAndGet()
        worker.execute {
            if (version != generation.get()) return@execute
            runCatching {
                val sm = c.getSystemService(ShortcutManager::class.java) ?: return@execute
                val limit = sm.maxShortcutCountPerActivity
                val targets = targets(items, limit)
                val pictures = Looks.pictures(c, targets.mapNotNull { it.avatar })
                val shortcuts = targets.mapIndexed { rank, t ->
                    shortcut(c, t.conv, t.title, Looks.adaptive(pictures[t.avatar], t.title))
                        .setRank(rank)
                        .setCategories(setOf(if (t.files) FILES else TEXT))
                        .build()
                }
                synchronized(this) {
                    if (version != generation.get()) return@execute
                    // Leave room for notifications and never replace all the app's dynamic shortcuts.
                    val others = sm.dynamicShortcuts.filter { old -> targets.none { it.id == old.id } }
                    val (stale, notifications) = others.partition { it.shareable() }
                    val overflow = notifications.sortedBy { it.rank }.drop(limit - targets.size)
                    val remove = (stale + overflow).map { it.id }
                    if (remove.isNotEmpty()) sm.removeDynamicShortcuts(remove)
                    if (shortcuts.isNotEmpty()) sm.addDynamicShortcuts(shortcuts)
                }
            }
        }
    }
}
