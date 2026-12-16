package org.libdither.chat

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class CallOutputTest {
    private val phone = Audio.Route(1, "earpiece", "Phone")
    private val speaker = Audio.Route(2, "speaker", "Speaker")
    private val builtIn = listOf(speaker, phone)
    private val output = CallOutput()

    @Test fun voiceStartsPrivateEvenAfterSpeakerAndCameraIsReversible() {
        assertEquals(phone.id, output.target(builtIn, speaker.id, false))
        assertEquals(speaker.id, output.target(builtIn, phone.id, true))
        assertEquals(phone.id, output.target(builtIn, speaker.id, false))
    }

    @Test fun keepAnAccessoryEvenOnCameraAndPreferTheOneInUse() {
        val wired = Audio.Route(3, "wired", "Headphones")
        for (kind in listOf("bluetooth", "usb", "hearing aid")) {
            val other = Audio.Route(4, kind, "Headset")
            assertEquals(other.id, output.target(builtIn + other, phone.id, false))
            assertEquals(other.id, output.target(builtIn + wired + other, other.id, true))
        }
    }

    @Test fun aTapWinsUntilUnpluggedOrTheCallEnds() {
        val headset = Audio.Route(3, "wired", "Headphones")
        output.picked = phone.id
        assertEquals(phone.id, output.target(builtIn + headset, headset.id, true))
        output.picked = headset.id
        assertEquals(phone.id, output.target(builtIn, null, false))
        assertNull(output.picked)
        output.picked = speaker.id
        assertEquals(speaker.id, output.target(builtIn, phone.id, false))
        assertEquals(phone.id, CallOutput().target(builtIn, speaker.id, false))
    }

    @Test fun aPairedLoudspeakerIsNotAHeadset() {
        val loud = Audio.Route(5, "bluetooth speaker", "Portable speaker")
        assertEquals(phone.id, output.target(builtIn + loud, phone.id, false))
        output.picked = loud.id
        assertEquals(loud.id, output.target(builtIn + loud, phone.id, false))
    }

    @Test fun missingHardware() {
        assertEquals(speaker.id, output.target(listOf(speaker), null, false))
        assertEquals(phone.id, output.target(listOf(phone), null, true))
        assertNull(output.target(emptyList(), null, false))
    }
}
