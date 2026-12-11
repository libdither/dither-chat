package org.libdither.chat

import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files

class DeviceFilterTest {
    private lateinit var sandbox: File
    private lateinit var root: File

    @Before
    fun setUp() {
        sandbox = Files.createTempDirectory("device-filter").toFile()
        root = File(sandbox, "storage").apply { mkdirs() }
    }

    @After
    fun tearDown() {
        sandbox.deleteRecursively()
    }

    @Test
    fun isVisiblePath_allowsNormalStoragePaths() {
        assertTrue(DeviceFilter.isVisiblePath(""))
        assertTrue(DeviceFilter.isVisiblePath("/"))
        assertTrue(DeviceFilter.isVisiblePath("DCIM/Camera/IMG_1.jpg"))
        assertTrue(DeviceFilter.isVisiblePath("Documents/report.pdf"))
        assertTrue(DeviceFilter.isVisiblePath("Documents/Android/notes.txt"))
        assertTrue(DeviceFilter.isVisiblePath("AndroidBackup/archive.zip"))
        assertTrue(DeviceFilter.isVisiblePath("Downloads/file..txt"))
    }

    @Test
    fun isVisiblePath_blocksDotfilesAndHiddenSegments() {
        assertFalse(DeviceFilter.isVisiblePath(".nomedia"))
        assertFalse(DeviceFilter.isVisiblePath(".env"))
        assertFalse(DeviceFilter.isVisiblePath(".hidden/secret.txt"))
        assertFalse(DeviceFilter.isVisiblePath("DCIM/.thumbnails/thumb.jpg"))
        assertFalse(DeviceFilter.isVisiblePath("foo/bar/.baz/file.png"))
        assertFalse(DeviceFilter.isVisiblePath("."))
        assertFalse(DeviceFilter.isVisiblePath(".."))
        assertFalse(DeviceFilter.isVisiblePath("/DCIM/.hidden"))
    }

    @Test
    fun isVisiblePath_blocksTopLevelAndroidDirectory() {
        assertFalse(DeviceFilter.isVisiblePath("Android"))
        assertFalse(DeviceFilter.isVisiblePath("Android/"))
        assertFalse(DeviceFilter.isVisiblePath("Android/data/org.example/files/secret.txt"))
        assertFalse(DeviceFilter.isVisiblePath("Android/obb/org.example/main.obb"))
        assertFalse(DeviceFilter.isVisiblePath("android/data/secret.txt"))
        assertFalse(DeviceFilter.isVisiblePath("ANDROID/media/pic.jpg"))
        assertFalse(DeviceFilter.isVisiblePath("/Android/data/a.txt"))
    }

    @Test
    fun resolveVisible_enforcesRootVisibilityTraversalAndSymlinks() {
        val outside = File(sandbox, "outside.txt").apply { writeText("out") }
        val photo = File(root, "DCIM/photo.jpg").apply { parentFile?.mkdirs(); writeText("img") }
        val nestedAndroid = File(root, "Documents/Android/note.txt").apply { parentFile?.mkdirs(); writeText("ok") }
        val dotfile = File(root, ".secret").apply { writeText("no") }
        val hiddenDirFile = File(root, "DCIM/.thumbnails/t.jpg").apply { parentFile?.mkdirs(); writeText("no") }
        val androidData = File(root, "Android/data/org.example/private.txt").apply { parentFile?.mkdirs(); writeText("no") }

        assertEquals(root.canonicalFile, DeviceFilter.resolveVisible(root, ""))
        assertEquals(photo.canonicalFile, DeviceFilter.resolveVisible(root, "DCIM/photo.jpg"))
        assertEquals(nestedAndroid.canonicalFile, DeviceFilter.resolveVisible(root, "Documents/Android/note.txt"))

        assertNull(DeviceFilter.resolveVisible(root, ".secret"))
        assertNull(DeviceFilter.resolveVisible(root, "DCIM/.thumbnails/t.jpg"))
        assertNull(DeviceFilter.resolveVisible(root, "Android"))
        assertNull(DeviceFilter.resolveVisible(root, "Android/data/org.example/private.txt"))
        assertNull(DeviceFilter.resolveVisible(root, "DCIM/../.secret"))
        assertNull(DeviceFilter.resolveVisible(root, "DCIM/../Android/data/org.example/private.txt"))
        assertNull(DeviceFilter.resolveVisible(root, "../outside.txt"))
        assertNull(DeviceFilter.resolveVisible(root, "DCIM/photo.jpg\u0000.png"))

        // Symlinks inside a visible folder pointing to blocked or outside targets must also be refused.
        val linkDot = File(root, "DCIM/link-dot.txt")
        val linkAndroid = File(root, "DCIM/link-android.txt")
        val linkOut = File(root, "DCIM/link-out.txt")
        Files.createSymbolicLink(linkDot.toPath(), dotfile.toPath())
        Files.createSymbolicLink(linkAndroid.toPath(), androidData.toPath())
        Files.createSymbolicLink(linkOut.toPath(), outside.toPath())
        assertNull(DeviceFilter.resolveVisible(root, "DCIM/link-dot.txt"))
        assertNull(DeviceFilter.resolveVisible(root, "DCIM/link-android.txt"))
        assertNull(DeviceFilter.resolveVisible(root, "DCIM/link-out.txt"))

        assertEquals(photo.canonicalFile, DeviceFilter.resolveVisibleFile(root, photo))
        assertNull(DeviceFilter.resolveVisibleFile(root, outside))
        assertNull(DeviceFilter.resolveVisibleFile(root, dotfile))
        assertNull(DeviceFilter.resolveVisibleFile(root, hiddenDirFile))
        assertNull(DeviceFilter.resolveVisibleFile(root, androidData))
    }

    @Test
    fun escapeLike_escapesSqlWildcardsAndBackslash() {
        assertEquals("", DeviceFilter.escapeLike(""))
        assertEquals("photo", DeviceFilter.escapeLike("photo"))
        assertEquals("100\\%", DeviceFilter.escapeLike("100%"))
        assertEquals("my\\_file", DeviceFilter.escapeLike("my_file"))
        assertEquals("a\\\\b", DeviceFilter.escapeLike("a\\b"))
        assertEquals("50\\%\\_\\\\test", DeviceFilter.escapeLike("50%_\\test"))
    }
}
