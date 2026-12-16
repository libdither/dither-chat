package org.libdither.chat

import android.content.Context
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject

private val HEADSETS = setOf("wired", "usb", "bluetooth", "hearing aid")

/**
 * Where call audio goes. Android 12+ picks among the devices the platform offers for communication
 * (setCommunicationDevice); before that, only speaker or earpiece.
 */
object Audio {
    private const val EARPIECE = -1
    private const val SPEAKER = -2

    class Route(val id: Int, val kind: String, val name: String)

    private fun am(c: Context) = c.getSystemService(AudioManager::class.java)

    private fun kind(type: Int) = when (type) {
        AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "speaker"
        AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "earpiece"
        AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_BLE_HEADSET -> "bluetooth"
        AudioDeviceInfo.TYPE_BLE_SPEAKER -> "bluetooth speaker"
        AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> "wired"
        AudioDeviceInfo.TYPE_USB_HEADSET -> "usb"
        AudioDeviceInfo.TYPE_HEARING_AID -> "hearing aid"
        else -> null
    }

    private fun label(kind: String, product: CharSequence?) = when (kind) {
        "speaker" -> "Speaker"
        "earpiece" -> "Phone"
        else -> product?.toString()?.takeIf { it.isNotBlank() } ?: kind.replaceFirstChar { it.uppercase() }
    }

    fun routes(c: Context): List<Route> =
        if (Build.VERSION.SDK_INT >= 31) am(c).availableCommunicationDevices.mapNotNull { d -> kind(d.type)?.let { Route(d.id, it, label(it, d.productName)) } }
        else listOf(Route(EARPIECE, "earpiece", "Phone"), Route(SPEAKER, "speaker", "Speaker"))

    fun current(c: Context): Int? =
        if (Build.VERSION.SDK_INT >= 31) am(c).communicationDevice?.id
        else @Suppress("DEPRECATION") if (am(c).isSpeakerphoneOn) SPEAKER else EARPIECE

    fun currentRoute(c: Context): Route? = current(c)?.let { id -> routes(c).firstOrNull { it.id == id } }

    fun select(c: Context, id: Int): Boolean {
        if (Build.VERSION.SDK_INT >= 31) {
            val device = am(c).availableCommunicationDevices.firstOrNull { it.id == id } ?: return false
            return am(c).setCommunicationDevice(device)
        }
        @Suppress("DEPRECATION")
        am(c).isSpeakerphoneOn = id == SPEAKER
        return true
    }

    // Older Android delegates headset routing to the system when speakerphone is off.
    fun legacyHeadset(c: Context): Boolean = Build.VERSION.SDK_INT < 31 &&
        am(c).getDevices(AudioManager.GET_DEVICES_OUTPUTS).any { kind(it.type) in HEADSETS }

    fun reset(c: Context) {
        if (Build.VERSION.SDK_INT >= 31) am(c).clearCommunicationDevice()
        else @Suppress("DEPRECATION") run { am(c).isSpeakerphoneOn = false }
    }

    fun state(c: Context): JSONObject = JSONObject()
        .put("t", "audio")
        .put("routes", JSONArray(routes(c).map { JSONObject().put("id", it.id).put("kind", it.kind).put("name", it.name) }))
        .put("current", current(c) ?: JSONObject.NULL)
}

/** One call's output preference. Only the local camera signals hands-free use. Never switch because
 * somebody else sent video, or because the call went live, was muted or changed pages. */
internal class CallOutput {
    var picked: Int? = null

    fun target(routes: List<Audio.Route>, current: Int?, camera: Boolean): Int? {
        picked?.let { id ->
            if (routes.any { it.id == id }) return id
            picked = null
        }
        val accessories = routes.filter { it.kind in HEADSETS }
        return (accessories.find { it.id == current } ?: accessories.firstOrNull()
            ?: routes.find { it.kind == if (camera) "speaker" else "earpiece" }
            ?: routes.firstOrNull())?.id
    }
}
