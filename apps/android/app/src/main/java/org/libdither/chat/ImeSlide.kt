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
}
