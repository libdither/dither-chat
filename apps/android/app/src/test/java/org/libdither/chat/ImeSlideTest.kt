package org.libdither.chat

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ImeSlideTest {
    private val linear = { t: Float -> t }
    private val easeOut = { t: Float -> 1 - (1 - t) * (1 - t) }

    @Test
    fun saysWhereTheKeyboardWillBe() {
        // 200 ms over 1000 px, a quarter gone: 40 ms on it is at 450.
        assertEquals(450, ImeSlide.ahead(250, 1000, 0.25f, 200, 40f, linear))
        assertEquals(550, ImeSlide.ahead(750, 0, 0.25f, 200, 40f, linear))
    }

    @Test
    fun followsTheCurveWhereverTheSlideStarted() {
        val from = 300
        val at = { t: Float -> Math.round(from + (1000 - from) * easeOut(t)) }
        assertEquals(at(0.5f), ImeSlide.ahead(at(0.3f), 1000, 0.3f, 200, 40f, easeOut))
    }

    @Test
    fun neverTurnsBackOrPassesTheEnd() {
        for ((start, end) in listOf(0 to 1000, 1000 to 0)) {
            var last = start
            for (i in 0..12) {
                val t = i / 12f
                val now = Math.round(start + (end - start) * easeOut(t))
                val told = ImeSlide.ahead(now, end, t, 200, 33f, easeOut)
                assertTrue(if (end > start) told in maxOf(now, last)..end else told in end..minOf(now, last))
                last = told
            }
            assertEquals(end, last)
        }
    }

    @Test
    fun aSlideUnderAFingerIsWhereItIs() {
        assertEquals(400, ImeSlide.ahead(400, 0, 0.6f, -1, 16f, linear))
    }

    @Test
    fun tellsTheWholeSlideAlongItsCurve() {
        for ((start, end) in listOf(0 to 1000, 1000 to 0)) {
            val at = { t: Float -> Math.round(start + (end - start) * easeOut(t)) }
            for (from in listOf(0f, 0.4f)) {
                val path = ImeSlide.path(at(from), end, from, 285, easeOut)!!
                assertEquals(at(from), path.first())
                assertEquals(end, path.last())
                path.forEachIndexed { i, h -> assertEquals(at(from + (1 - from) * i / (path.size - 1)).toFloat(), h.toFloat(), 2f) }
            }
        }
    }

    @Test
    fun aSlideUnderAFingerOrOverHasNoPath() {
        assertEquals(null, ImeSlide.path(400, 0, 0.6f, -1, linear))
        assertEquals(null, ImeSlide.path(400, 400, 1f, 285, linear))
        // Animations turned off.
        assertEquals(null, ImeSlide.path(0, 400, 0f, 0, linear))
    }

    @Test
    fun tellsItAgainOnlyWhenItTurnsOutOtherwise() {
        val told = ImeSlide.Told(5000, 800)
        assertTrue(ImeSlide.changed(null, told, 16.7f))
        assertTrue(!ImeSlide.changed(told, ImeSlide.Told(5001, 800), 16.7f))
        assertTrue(ImeSlide.changed(told, ImeSlide.Told(5017, 800), 16.7f))
        assertTrue(ImeSlide.changed(told, ImeSlide.Told(5000, 0), 16.7f))
    }

    @Test
    fun leadsMoreGoingUpThanDown() {
        assertTrue(ImeSlide.leadMs(true, 16.7f) > ImeSlide.leadMs(false, 16.7f))
    }
}
