package org.libdither.chat

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Handler
import android.os.Looper

/**
 * Pure change detector for ConnectivityManager default-network callbacks.
 *
 * Registering `registerDefaultNetworkCallback` delivers an immediate initial burst (`onAvailable`,
 * `onCapabilitiesChanged`, `onLinkPropertiesChanged`) for the already-active network. That baseline is absorbed without
 * firing so launching or returning to the app does not emit a spurious network-change wake; subsequent handle swaps,
 * transport changes (Wi-Fi <-> cellular, VPN up/down), validation gains, or IP rebinds return `true`.
 */
internal class NetworkChangeTracker {
    private var currentHandle: Long? = null
    private var seenAny = false
    private var lastTransports: Int? = null
    private var lastValidated: Boolean? = null
    private var lastAddresses: Set<String>? = null

    fun reset() {
        currentHandle = null
        seenAny = false
        lastTransports = null
        lastValidated = null
        lastAddresses = null
    }

    fun onAvailable(handle: Long): Boolean {
        val hadAny = seenAny
        seenAny = true
        val prev = currentHandle
        if (prev == handle) return false
        currentHandle = handle
        lastTransports = null
        lastValidated = null
        lastAddresses = null
        // Ignore the initial registration callback; fire once the default network actually switches or returns after loss.
        return hadAny
    }

    fun onLost(handle: Long) {
        if (currentHandle != handle) return
        currentHandle = null
        lastTransports = null
        lastValidated = null
        lastAddresses = null
    }

    fun onCapabilitiesChanged(handle: Long, transports: Int, validated: Boolean): Boolean {
        if (currentHandle == null) {
            currentHandle = handle
            seenAny = true
        }
        if (currentHandle != handle) return false
        val prevT = lastTransports
        val prevV = lastValidated
        lastTransports = transports
        lastValidated = validated
        if (prevT == null || prevV == null) return false
        return transports != prevT || (!prevV && validated)
    }

    fun onLinkPropertiesChanged(handle: Long, addresses: Set<String>): Boolean {
        if (currentHandle == null) {
            currentHandle = handle
            seenAny = true
        }
        if (currentHandle != handle) return false
        val prev = lastAddresses
        lastAddresses = addresses
        if (prev == null) return false
        return addresses != prev
    }
}

/**
 * Watches Android's default network while the activity is in the foreground and tells the WebView bridge when the
 * active transport, VPN, or link addresses change (where WebView's `window.ononline` often stays silent).
 */
internal class NetworkWatch(context: Context, private val onChange: () -> Unit) {
    private val cm = context.getSystemService(ConnectivityManager::class.java)
    private val main = Handler(Looper.getMainLooper())
    private val tracker = NetworkChangeTracker()
    private var callback: ConnectivityManager.NetworkCallback? = null

    fun start() {
        if (callback != null || cm == null) return
        tracker.reset()
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                notifyIf(tracker.onAvailable(network.networkHandle))
            }

            override fun onLost(network: Network) {
                tracker.onLost(network.networkHandle)
            }

            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                notifyIf(tracker.onCapabilitiesChanged(network.networkHandle, transportBits(caps), caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)))
            }

            override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
                val addrs = linkProperties.linkAddresses.mapTo(HashSet()) { it.toString() }
                notifyIf(tracker.onLinkPropertiesChanged(network.networkHandle, addrs))
            }
        }
        val ok = runCatching { cm.registerDefaultNetworkCallback(cb) }.isSuccess
        if (ok) callback = cb
    }

    fun stop() {
        val cb = callback ?: return
        callback = null
        tracker.reset()
        runCatching { cm?.unregisterNetworkCallback(cb) }
    }

    private fun notifyIf(changed: Boolean) {
        if (changed) main.post(onChange)
    }

    companion object {
        private val TRANSPORTS = intArrayOf(
            NetworkCapabilities.TRANSPORT_WIFI,
            NetworkCapabilities.TRANSPORT_CELLULAR,
            NetworkCapabilities.TRANSPORT_ETHERNET,
            NetworkCapabilities.TRANSPORT_VPN,
            NetworkCapabilities.TRANSPORT_BLUETOOTH,
        )

        private fun transportBits(caps: NetworkCapabilities): Int {
            var bits = 0
            for (i in TRANSPORTS.indices) if (caps.hasTransport(TRANSPORTS[i])) bits = bits or (1 shl i)
            return bits
        }
    }
}
