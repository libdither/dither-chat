package org.libdither.chat

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BitmapShader
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.drawable.Icon
import android.util.Base64
import java.io.File
import java.security.MessageDigest

/**
 * Notification avatars, disk cache, and badge rendering.
 *
 * How a notification looks: the network's mark as the small icon (status bar and header, in the network's colour).
 * A conversation notification is drawn by the system from its shortcut's picture with that mark as a badge; the
 * others carry a picture (the sender's, or for a list row the chat's), round, with the network's badge in a corner,
 * as the large icon. sw.js draws the same for browsers. Without a picture, the title's first letter on a plain disc.
 */
object Looks {
    class Look(val small: Int, val color: Int, val large: Bitmap?)

    private val NETWORKS = mapOf(
        "discord" to (R.drawable.ic_net_discord to 0xFF5865F2.toInt()),
        "signal" to (R.drawable.ic_net_signal to 0xFF3A91F5.toInt()),
        "matrix" to (R.drawable.ic_net_matrix to 0xFF0DBD8B.toInt()),
        "whatsapp" to (R.drawable.ic_net_whatsapp to 0xFF1DAA61.toInt()),
    )
    private const val SIZE = 192
    private const val AVATAR_TARGET = 216
    private const val GREY = 0xFF5C6370.toInt()

    fun of(c: Context, network: String, icon: String?, title: String): Look? {
        val (glyph, color) = NETWORKS[network] ?: return null
        val pic = icon?.let { runCatching { picture(c, it) }.getOrNull() }
        val large = runCatching { draw(c, pic, glyph to color, title) }.getOrNull()
        return Look(glyph, color, large)
    }

    /** A list row's large icon: the chat's picture with the network's badge, when the network has a mark. */
    fun row(c: Context, network: String, pic: Bitmap?, title: String): Bitmap? =
        runCatching { draw(c, pic, NETWORKS[network], title) }.getOrNull()

    /** The network's mark and colour, or the app's. */
    fun badge(c: Context, network: String): Pair<Int, Int> =
        NETWORKS[network] ?: (R.drawable.ic_notification to c.getColor(R.color.accent))

    /**
     * Largest power-of-two `inSampleSize` keeping both dimensions at least [reqSize] (or 1 if already small), while
     * also capping total decoded pixels to [maxPixels] so extreme aspect ratios cannot OOM the process.
     */
    internal fun calculateInSampleSize(width: Int, height: Int, reqSize: Int, maxPixels: Long = 1_048_576L): Int {
        if (width <= 0 || height <= 0 || reqSize <= 0) return 1
        var sample = 1
        while (width / (sample * 2) >= reqSize && height / (sample * 2) >= reqSize) {
            sample *= 2
        }
        while ((width / sample).toLong() * (height / sample).toLong() > maxPixels) {
            sample *= 2
        }
        return sample
    }

    private fun decodeDownsampled(bytes: ByteArray): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        val opts = BitmapFactory.Options().apply {
            inSampleSize = calculateInSampleSize(bounds.outWidth, bounds.outHeight, AVATAR_TARGET)
        }
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
    }

    private fun decodeDownsampled(path: String): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(path, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        val opts = BitmapFactory.Options().apply {
            inSampleSize = calculateInSampleSize(bounds.outWidth, bounds.outHeight, AVATAR_TARGET)
        }
        return BitmapFactory.decodeFile(path, opts)
    }

    /** Writes [bytes] to a temp file in [dir] and renames it over [target] so concurrent readers never see partial files. */
    internal fun writeAtomic(dir: File, target: File, bytes: ByteArray) {
        val tmp = File.createTempFile("pic-", ".tmp", dir)
        try {
            tmp.writeBytes(bytes)
            if (!tmp.renameTo(target)) tmp.delete()
        } catch (e: Throwable) {
            tmp.delete()
            throw e
        }
    }

    /**
     * A picture by its hub path, kept on disk: the same people and servers come back, and the hub can be slow to
     * fetch one it has not seen (it warms the push's pictures first, but waits for them only so long).
     */
    fun picture(c: Context, src: String): Bitmap? {
        if (src.startsWith("data:")) {
            val raw = Base64.decode(src.substringAfter(","), Base64.DEFAULT)
            return decodeDownsampled(raw)
        }
        val dir = File(c.cacheDir, "pictures").apply { mkdirs() }
        val file = File(dir, MessageDigest.getInstance("SHA-256").digest(src.toByteArray()).joinToString("") { "%02x".format(it) })
        if (file.isFile) decodeDownsampled(file.path)?.let { file.setLastModified(System.currentTimeMillis()); return it }
        val bytes = Hub.bytes(c, src, 8_000) ?: return null
        val pic = decodeDownsampled(bytes) ?: return null
        runCatching {
            writeAtomic(dir, file, bytes)
            // Keeps the newest 300 (skipping in-flight temp files).
            dir.listFiles { f -> !f.name.endsWith(".tmp") }
                ?.takeIf { it.size > 300 }
                ?.sortedByDescending { it.lastModified() }
                ?.drop(300)
                ?.forEach { it.delete() }
        }
        return pic
    }

    /** Several pictures at once, each fetched on its own thread, so a slow one does not hold up the others. */
    fun pictures(c: Context, srcs: Collection<String>): Map<String, Bitmap?> {
        val out = java.util.Collections.synchronizedMap(HashMap<String, Bitmap?>())
        srcs.toSet().map { src -> Thread { out[src] = runCatching { picture(c, src) }.getOrNull() }.apply { start() } }.forEach { it.join(10_000) }
        return synchronized(out) { HashMap(out) }
    }

    /**
     * The picture in a circle, for a Person: no ring and no badge, since the conversation's badge is the system's.
     * Some versions crop a message's avatar round themselves and some (the emulator's Android 15) draw it square.
     */
    fun round(pic: Bitmap, size: Int = SIZE): Bitmap {
        val out = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        val g = Canvas(out)
        val p = Paint(Paint.ANTI_ALIAS_FLAG)
        g.drawCircle(size / 2f, size / 2f, size / 2f, p)
        p.xfermode = PorterDuffXfermode(PorterDuff.Mode.SRC_IN)
        g.saveLayer(null, p)
        cover(g, pic, RectF(0f, 0f, size.toFloat(), size.toFloat()))
        g.restore()
        return out
    }

    /**
     * A shortcut's adaptive icon: the picture in the middle 72 of 108, which the launcher's mask leaves whole, on
     * its own edges blown up; without one, the title's first letter on a stable colour.
     */
    fun adaptive(pic: Bitmap?, title: String): Icon {
        val size = 216
        val out = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        val g = Canvas(out)
        val inner = RectF(size / 6f, size / 6f, size * 5 / 6f, size * 5 / 6f)
        if (pic != null) {
            cover(g, pic, RectF(0f, 0f, size.toFloat(), size.toFloat()))
            cover(g, pic, inner)
        } else {
            // Help distinguish several shortcuts even when the hub has no picture for them.
            val hue = kotlin.math.abs(title.hashCode() % 360).toFloat()
            g.drawColor(Color.HSVToColor(floatArrayOf(hue, 0.64f, 0.52f)))
            letter(g, title, size / 2f, inner.width())
        }
        return Icon.createWithAdaptiveBitmap(out)
    }

    /** Draws the picture over `to`, its shorter side filling it. */
    private fun cover(g: Canvas, pic: Bitmap, to: RectF) {
        val k = maxOf(to.width() / pic.width, to.height() / pic.height)
        val p = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
        p.shader = BitmapShader(pic, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP).apply {
            setLocalMatrix(Matrix().apply { setScale(k, k); postTranslate(to.centerX() - pic.width * k / 2, to.centerY() - pic.height * k / 2) })
        }
        g.drawRect(to, p)
    }

    private fun letter(g: Canvas, title: String, r: Float, size: Float) {
        val p = Paint(Paint.ANTI_ALIAS_FLAG)
        p.color = Color.WHITE
        p.textSize = size * 0.45f
        p.textAlign = Paint.Align.CENTER
        p.isFakeBoldText = true
        val letter = title.trim().firstOrNull()?.uppercase() ?: "?"
        g.drawText(letter, r, r - (p.descent() + p.ascent()) / 2, p)
    }

    private fun draw(c: Context, pic: Bitmap?, mark: Pair<Int, Int>?, title: String): Bitmap {
        val out = Bitmap.createBitmap(SIZE, SIZE, Bitmap.Config.ARGB_8888)
        val g = Canvas(out)
        val r = SIZE / 2f
        val p = Paint(Paint.ANTI_ALIAS_FLAG)
        if (pic != null) {
            // Cover: the shorter side fills the circle.
            val k = SIZE.toFloat() / minOf(pic.width, pic.height)
            p.shader = BitmapShader(pic, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP).apply {
                setLocalMatrix(Matrix().apply { setScale(k, k); postTranslate((SIZE - pic.width * k) / 2, (SIZE - pic.height * k) / 2) })
            }
            g.drawCircle(r, r, r, p)
            p.shader = null
        } else {
            p.color = GREY
            g.drawCircle(r, r, r, p)
            letter(g, title, r, SIZE.toFloat())
        }
        // The badge: the network's colour behind its white mark, ringed so it stands off any picture.
        val (glyph, color) = mark ?: return out
        val b = SIZE * 0.2f
        val x = SIZE - b
        p.color = Color.WHITE
        g.drawCircle(x, x, b + SIZE * 0.025f, p)
        p.color = color
        g.drawCircle(x, x, b, p)
        val half = (b * 0.6f).toInt()
        c.getDrawable(glyph)?.mutate()?.apply {
            setTint(Color.WHITE)
            setBounds((x - half).toInt(), (x - half).toInt(), (x + half).toInt(), (x + half).toInt())
            draw(g)
        }
        return out
    }
}
