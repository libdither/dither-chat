package org.libdither.chat

import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import android.widget.Toast
import org.json.JSONArray
import org.json.JSONObject

/** One pending Android share. Only the activity keeps the URIs, for as long as the picker is open. */
internal class IncomingShare(private val activity: MainActivity) {
    private data class Batch(val id: Int, val uris: List<Uri>)
    @Volatile private var batch: Batch? = null
    private var sequence = 0
    private var message: JSONObject? = null

    private fun notice(text: String) = Toast.makeText(activity, text, Toast.LENGTH_LONG).show()

    fun receive(i: Intent) {
        if (i.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return
        if (batch != null) return notice("Finish the previous share first, then share again.")
        val error = "Could not read this share. Try sharing again from Files."
        val (uris, text) = runCatching { contents(i) }.getOrNull() ?: return notice(error)
        if (uris.isEmpty() && text.isBlank()) return notice(error)
        // No file paths, network URLs or references to this app's own private provider.
        if (uris.any { it.scheme != "content" || it.authority.isNullOrEmpty() ||
                it.authority?.substringAfterLast('@') == "${activity.packageName}.files" }) return notice(error)

        val pending = Batch(++sequence, uris)
        batch = pending
        // Querying a remote document provider can block. The page only needs names and types to offer a draft.
        Device.run(activity, {
            val files = JSONArray()
            for ((index, uri) in uris.withIndex()) {
                val resolver = activity.contentResolver
                val label = runCatching {
                    resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
                        if (it.moveToFirst()) it.getString(0) else null
                    }
                }.getOrNull()
                val name = HubFiles.safeName(label ?: "file-${index + 1}")
                val mime = runCatching { resolver.getType(uri) }.getOrNull()?.takeUnless { '*' in it }
                    ?: MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase())
                    ?: i.type?.takeUnless { '*' in it } ?: "application/octet-stream"
                files.put(JSONObject().put("name", name).put("mime", mime))
            }
            val target = ConversationShortcuts.selected(activity, i.getStringExtra(Intent.EXTRA_SHORTCUT_ID))
            BridgeEvent.SHARE.message().put(BridgeField.CONVERSATION_ID, target).put(BridgeField.ID, pending.id).put(BridgeField.FILES, files).put(BridgeField.TEXT, text)
        }) {
            if (batch !== pending || activity.isDestroyed) return@run
            if (it.has("error")) {
                clear()
                notice(error)
            } else {
                message = it
                activity.bridge?.offerShare()
            }
        }
    }

    /** On a warm share or a new page's hello, including after a WebView reload. */
    fun offer(ready: Boolean, send: (JSONObject) -> Unit) {
        val m = message ?: return
        if (ready) send(m) else {
            clear()
            notice("Update the hub to share to this app.")
        }
    }

    fun clear(id: Int? = null) {
        if (id != null && id != batch?.id) return
        batch = null
        message = null
    }

    /** WebView request thread. A stale URL must never return a later share's file. */
    fun uri(id: String?, index: String?): Uri? =
        batch?.takeIf { it.id.toString() == id }?.uris?.getOrNull(index?.toIntOrNull() ?: -1)

    @Suppress("DEPRECATION")
    private fun contents(i: Intent): Pair<List<Uri>, String> {
        // Android usually copies the extras to ClipData as well. Read each item just once, in sender order.
        val clip = i.clipData
        val items = if (clip == null) emptyList() else List(clip.itemCount) { clip.getItemAt(it) }
        val streams = when (val raw = i.extras?.get(Intent.EXTRA_STREAM)) {
            null -> items.mapNotNull { it.uri }
            is Uri -> listOf(raw)
            is List<*> -> raw.map { it as Uri }
            else -> error("Invalid file list")
        }
        val text = when (val raw = i.extras?.get(Intent.EXTRA_TEXT)) {
            is CharSequence -> raw.toString()
            is List<*> -> raw.filterIsInstance<CharSequence>().joinToString("\n")
            else -> items.mapNotNull { it.text }.joinToString("\n")
        }
        return streams to text
    }
}
