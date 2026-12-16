package org.libdither.chat

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NetworkWatchTest {
    @Test
    fun absorbsInitialRegistrationBaselineWithoutFiring() {
        val tracker = NetworkChangeTracker()
        assertFalse(tracker.onAvailable(10L))
        assertFalse(tracker.onCapabilitiesChanged(10L, transports = 0b0001, validated = true))
        assertFalse(tracker.onLinkPropertiesChanged(10L, setOf("192.0.2.10/24")))
        // Repeating the same state stays quiet.
        assertFalse(tracker.onAvailable(10L))
        assertFalse(tracker.onCapabilitiesChanged(10L, transports = 0b0001, validated = true))
        assertFalse(tracker.onLinkPropertiesChanged(10L, setOf("192.0.2.10/24")))
    }

    @Test
    fun firesOnNetworkHandleSwitchAndRebaselinesNewNetwork() {
        val tracker = NetworkChangeTracker()
        assertFalse(tracker.onAvailable(10L))
        assertFalse(tracker.onCapabilitiesChanged(10L, transports = 0b0001, validated = true))
        assertFalse(tracker.onLinkPropertiesChanged(10L, setOf("192.0.2.10/24")))

        // Wi-Fi -> cellular: new default network fires once, and its initial caps/addresses become its baseline.
        assertTrue(tracker.onAvailable(20L))
        assertFalse(tracker.onCapabilitiesChanged(20L, transports = 0b0010, validated = true))
        assertFalse(tracker.onLinkPropertiesChanged(20L, setOf("198.51.100.4/32")))
    }

    @Test
    fun firesOnTransportChangeValidationGainAndAddressRebind() {
        val tracker = NetworkChangeTracker()
        assertFalse(tracker.onAvailable(10L))
        assertFalse(tracker.onCapabilitiesChanged(10L, transports = 0b0001, validated = false))
        assertFalse(tracker.onLinkPropertiesChanged(10L, setOf("192.0.2.10/24")))

        // Captive portal / network validation completes.
        assertTrue(tracker.onCapabilitiesChanged(10L, transports = 0b0001, validated = true))
        // Losing validation alone does not trigger a reconnect storm.
        assertFalse(tracker.onCapabilitiesChanged(10L, transports = 0b0001, validated = false))
        // VPN transport added (e.g., tailnet tunnel comes up).
        assertTrue(tracker.onCapabilitiesChanged(10L, transports = 0b1001, validated = false))
        // Link address rebinds (e.g., DHCP or IPv6 change).
        assertTrue(tracker.onLinkPropertiesChanged(10L, setOf("192.0.2.10/24", "2001:db8::2/64")))
    }

    @Test
    fun firesWhenNetworkReturnsAfterLossAndRespectsReset() {
        val tracker = NetworkChangeTracker()
        assertFalse(tracker.onAvailable(10L))
        tracker.onLost(10L)
        assertTrue(tracker.onAvailable(10L))

        tracker.reset()
        assertFalse(tracker.onAvailable(30L))
    }

    @Test
    fun ignoresStaleCallbacksFromPreviousNetwork() {
        val tracker = NetworkChangeTracker()
        assertFalse(tracker.onAvailable(10L))
        assertTrue(tracker.onAvailable(20L))
        assertFalse(tracker.onCapabilitiesChanged(10L, transports = 0b0100, validated = true))
        assertFalse(tracker.onLinkPropertiesChanged(10L, setOf("203.0.113.5/24")))
    }
}
