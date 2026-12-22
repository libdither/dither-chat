package org.libdither.chat

import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.verify.domain.DomainVerificationManager
import android.content.pm.verify.domain.DomainVerificationUserState
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import org.json.JSONObject

/** Android remembers component states across process death. Only the disabled-by-default Link* aliases
 * are switchable, never the launcher. The page rechecks the particular link before taking it. */
internal class Links(private val activity: MainActivity) {
    private val pm = activity.packageManager
    private val pkg = activity.packageName
    private val aliases by lazy {
        val prefix = "org.libdither.chat.Link"
        pm.getPackageInfo(pkg, PackageManager.GET_ACTIVITIES or PackageManager.MATCH_DISABLED_COMPONENTS)
            .activities.orEmpty().filter { it.name.startsWith(prefix) && it.targetActivity != null }
            .associate { it.name.removePrefix(prefix) to ComponentName(pkg, it.name) }
    }
    private var enabled: Set<String>? = null
    private var ready = false
    private val main = Handler(Looper.getMainLooper())
    private var dialog: AlertDialog? = null
    private var pending: Uri? = null
    private var serial = 0
    private val timeout = Runnable {
        if (!ready) set(emptySet())
        finish(serial, false)
    }

    /** Settings applies to the whole app. The page intersects these sites with each account's handlers. */
    fun selectedHosts(): List<String>? {
        if (Build.VERSION.SDK_INT < 31) return null
        return runCatching {
            val state = activity.getSystemService(DomainVerificationManager::class.java)
                .getDomainVerificationUserState(pkg) ?: return null
            if (!state.isLinkHandlingAllowed) return emptyList()
            state.hostToStateMap.filterValues {
                it == DomainVerificationUserState.DOMAIN_STATE_SELECTED || it == DomainVerificationUserState.DOMAIN_STATE_VERIFIED
            }.keys.sorted()
        }.getOrNull()
    }

    private fun set(kinds: Set<String>) {
        if (enabled == kinds) return
        for ((kind, component) in aliases) {
            // Older Android ignores advanced paths. Never take over every page of a profile site.
            val supported = Build.VERSION.SDK_INT >= 31 || kind !in setOf("Instagram", "X", "XPost")
            val state = if (supported && kind in kinds) PackageManager.COMPONENT_ENABLED_STATE_ENABLED else PackageManager.COMPONENT_ENABLED_STATE_DEFAULT
            if (pm.getComponentEnabledSetting(component) != state) {
                pm.setComponentEnabledSetting(component, state, PackageManager.DONT_KILL_APP)
            }
        }
        enabled = kinds
    }

    /** The page has synced accounts, or knows it cannot (signed out, offline). */
    fun synced(kinds: Set<String>) {
        set(kinds)
        if (!ready) {
            ready = true
            deliver()
        }
    }

    fun loading() {
        ready = false
        serial++ // a reply from the old page cannot take the new page's link
    }

    fun unavailable() {
        loading()
        set(emptySet())
        finish(serial, false)
    }

    fun receive(i: Intent) {
        val u = i.data ?: return
        if (i.action != Intent.ACTION_VIEW || i.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return
        if (u.scheme !in setOf("https", "http", "tg") || u.host.isNullOrEmpty()) return
        // Explicit intents can bypass filters. Only accept the same URLs Android would offer this app.
        if (pm.queryIntentActivities(view(u).setPackage(pkg), PackageManager.MATCH_DEFAULT_ONLY)
                .none { it.activityInfo.name == i.component?.className }) return
        clear()
        pending = u
        when {
            u.userInfo != null || u.port != -1 -> finish(serial, false)
            activity.bridge == null -> unavailable()
            ready -> deliver()
            // A cold start needs to load the WebView and sync accounts before checking the link.
            else -> main.postDelayed(timeout, 30_000)
        }
    }

    private fun deliver() {
        val u = pending ?: return
        main.removeCallbacks(timeout)
        main.postDelayed(timeout, 12_000)
        activity.bridge?.sendLive(BridgeEvent.LINK.message().put(BridgeField.ID, serial).put(BridgeField.URL, u.toString()))
    }

    /** Grant the page only the tap it checked. A later tap, reload or timeout supersedes it. */
    fun finish(id: Int, handled: Boolean): Boolean {
        val u = pending ?: return false
        if (serial != id) return false
        clear()
        if (!handled && !activity.isFinishing) {
            dialog = AlertDialog.Builder(activity)
                .setTitle("Can’t open this link in dither")
                .setMessage("The link may be unsupported or the account unavailable.")
                .setPositiveButton("Open elsewhere") { _, _ -> external(u, true) }
                .setNeutralButton("Copy link") { _, _ ->
                    activity.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Link", u.toString()))
                }
                .setNegativeButton("Cancel", null).show()
        }
        return handled
    }

    fun clear() {
        serial++
        pending = null
        main.removeCallbacks(timeout)
        dialog?.dismiss()
        dialog = null
    }

    private fun view(u: Uri) = Intent(Intent.ACTION_VIEW, u).addCategory(Intent.CATEGORY_BROWSABLE)

    /** A page's “Open in …” and a declined tap both need a way out even when dither is the default. */
    fun external(u: Uri, declined: Boolean = false) {
        val intent = view(u)
        val ourLink = declined || pm.queryIntentActivities(view(u).setPackage(pkg), PackageManager.MATCH_DEFAULT_ONLY).isNotEmpty()
        val target = if (ourLink) Intent.createChooser(intent, "Open link").putExtra(Intent.EXTRA_EXCLUDE_COMPONENTS, aliases.values.toTypedArray()) else intent
        runCatching { activity.startActivity(target) }.onFailure {
            Toast.makeText(activity, "No app could open this link", Toast.LENGTH_SHORT).show()
        }
    }
}
