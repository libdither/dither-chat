package org.libdither.chat

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test
import java.util.TimeZone

class CameraTest {
    @Test
    fun zoomPresets_multiLensPixel() {
        assertEquals(listOf(0.5f, 1f, 2f, 5f), CameraLogic.zoomPresets(0.5f, 8f))
        assertEquals(listOf(0.62f, 1f, 2f), CameraLogic.zoomPresets(0.62f, 4f))
    }

    @Test
    fun zoomPresets_singleLensAndFixed() {
        assertEquals(listOf(1f, 2f), CameraLogic.zoomPresets(1f, 4f))
        assertEquals(listOf(1f), CameraLogic.zoomPresets(1f, 1f))
    }

    @Test
    fun modeOrder_respectsAvailableExtensions() {
        assertEquals(listOf("photo", "video"), CameraLogic.modeOrder(emptySet()))
        assertEquals(
            listOf("night", "portrait", "photo", "video", "hdr", "auto"),
            CameraLogic.modeOrder(setOf("auto", "hdr", "night", "portrait")),
        )
        assertEquals(
            listOf("night", "photo", "video"),
            CameraLogic.modeOrder(setOf("night")),
        )
    }

    @Test
    fun captureFileName_matchesGrapheneFormat() {
        val prev = TimeZone.getDefault()
        TimeZone.setDefault(TimeZone.getTimeZone("UTC"))
        try {
            // 2026-12-08T19:45:03Z
            val ms = 1796759103000L
            assertEquals("IMG_20261208_194503.jpg", CameraLogic.captureFileName("IMG", ms, 0, "jpg"))
            assertEquals("IMG_20261208_194503_2.jpg", CameraLogic.captureFileName("IMG", ms, 2, "jpg"))
            assertEquals("VID_20261208_194503.mp4", CameraLogic.captureFileName("VID", ms, 0, "mp4"))
        } finally {
            TimeZone.setDefault(prev)
        }
    }

    @Test
    fun clampRect_scalesAndClamps() {
        assertArrayEquals(intArrayOf(0, 120, 1080, 1440), CameraLogic.clampRect(0.0, 40.0, 360.0, 480.0, 3f, 1080, 2400))
        assertArrayEquals(intArrayOf(0, 0, 1080, 2400), CameraLogic.clampRect(-10.0, -5.0, 500.0, 999.0, 3f, 1080, 2400))
    }

    @Test
    fun surfaceRotation_mapsQuadrants() {
        assertEquals(0, CameraLogic.surfaceRotation(0))
        assertEquals(0, CameraLogic.surfaceRotation(350))
        assertEquals(3, CameraLogic.surfaceRotation(90))
        assertEquals(2, CameraLogic.surfaceRotation(180))
        assertEquals(1, CameraLogic.surfaceRotation(270))
    }
}
