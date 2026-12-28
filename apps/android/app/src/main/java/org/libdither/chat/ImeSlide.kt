package org.libdither.chat

/**
 * Where the keyboard will be when the page has drawn. The page hears of a frame of the slide by message and draws it a
 * frame or two later, so told the height of now it is always behind: rising, the keyboard covered the message box.
 */
object ImeSlide {
    /** Frames ahead while it rises: one for the message, one for the page to draw. */
    private const val RISING = 2
    /** One while it goes down: too few leaves a strip of the chat's colour, too many puts the box under the keyboard. */
    private const val FALLING = 1

    fun leadMs(rising: Boolean, frameMs: Float): Float = frameMs * (if (rising) RISING else FALLING)

    /**
     * The height [leadMs] from now, between [now] and the slide's [end]. [fraction] is how much of its [durationMs] has
     * gone, [ease] its curve. A slide that follows a finger has no duration, and is where it is.
     */
    fun ahead(now: Int, end: Int, fraction: Float, durationMs: Long, leadMs: Float, ease: (Float) -> Float): Int {
        if (durationMs <= 0 || fraction !in 0f..1f) return now
        val done = ease(fraction)
        if (done >= 1f) return end
        val then = ease(minOf(1f, fraction + leadMs / durationMs))
        // What is left of the way from here, so where the slide started does not matter.
        val part = ((then - done) / (1f - done)).coerceIn(0f, 1f)
        return Math.round(now + (end - now) * part)
    }

    /** Enough straight pieces that none is a pixel or two off the curve. */
    private const val STEPS = 16

    /**
     * The rest of the slide at even steps, from [now] to [end], for a page that moves the message box by itself. Null
     * for one that follows a finger, or is over.
     */
    fun path(now: Int, end: Int, fraction: Float, durationMs: Long, ease: (Float) -> Float): IntArray? {
        if (durationMs <= 0 || fraction !in 0f..1f || fraction == 1f) return null
        val left = (1f - fraction) * durationMs
        return IntArray(STEPS + 1) { if (it == STEPS) end else ahead(now, end, fraction, durationMs, left * it / STEPS, ease) }
    }

    /** What the page was told of a slide: when it began (uptime, ms) and the height it ends at (px). */
    data class Told(val began: Long, val end: Int)

    /**
     * Whether the page needs the slide again: it was told of none, or of one that ends elsewhere or began more than
     * half a frame off (Android starts a slide's clock at its first drawn frame, after its first report).
     */
    fun changed(told: Told?, now: Told, frameMs: Float): Boolean =
        told == null || told.end != now.end || Math.abs(told.began - now.began) > frameMs / 2
}
