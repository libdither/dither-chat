package org.libdither.chat

import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.Locale

class UploadsTest {
    private lateinit var dir: File

    @Before
    fun setUp() {
        dir = Files.createTempDirectory("uploads-test").toFile()
    }

    @After
    fun tearDown() {
        dir.deleteRecursively()
    }

    @Test
    fun chunkingProgressAndBackoffCalculations() {
        val piece = Uploads.PIECE
        assertEquals(8 * 1024 * 1024, piece)

        assertEquals(0, Uploads.nextPieceLength(0L, 0L))
        assertEquals(1024, Uploads.nextPieceLength(1024L, 0L))
        assertEquals(piece, Uploads.nextPieceLength(piece.toLong(), 0L))
        assertEquals(piece, Uploads.nextPieceLength(piece * 2L + 500L, 0L))
        assertEquals(500, Uploads.nextPieceLength(piece * 2L + 500L, piece * 2L))
        assertEquals(0, Uploads.nextPieceLength(100L, 120L))

        assertEquals(0, Uploads.progressPermille(0L, 0L))
        assertEquals(0, Uploads.progressPermille(0L, 1000L))
        assertEquals(500, Uploads.progressPermille(500L, 1000L))
        assertEquals(1000, Uploads.progressPermille(1200L, 1000L))

        assertEquals(2_000L, Uploads.retryBackoffMs(1))
        assertEquals(4_000L, Uploads.retryBackoffMs(2))
        assertEquals(32_000L, Uploads.retryBackoffMs(5))
        assertEquals(60_000L, Uploads.retryBackoffMs(6))
        assertEquals(60_000L, Uploads.retryBackoffMs(12))

        assertEquals("0 B", Uploads.formatBytes(0, Locale.US))
        assertEquals("512 B", Uploads.formatBytes(512, Locale.US))
        assertEquals("1.0 KB", Uploads.formatBytes(1024, Locale.US))
        assertEquals("10 KB", Uploads.formatBytes(10 * 1024, Locale.US))
        assertEquals("8.0 MB", Uploads.formatBytes(8L * 1024 * 1024, Locale.US))
        assertEquals("1.5 GB", Uploads.formatBytes((1.5 * 1024 * 1024 * 1024).toLong(), Locale.US))
        assertEquals("1,5 GB", Uploads.formatBytes((1.5 * 1024 * 1024 * 1024).toLong(), Locale.GERMANY))
    }

    @Test
    fun classifyPieceResponse_distinguishesOkConflictFatalAndRetryable() {
        assertEquals(Uploads.PieceResponse.Ok, Uploads.classifyPieceResponse(200, ""))
        assertEquals(Uploads.PieceResponse.Ok, Uploads.classifyPieceResponse(204, ""))

        assertEquals(Uploads.PieceResponse.Conflict(4096L), Uploads.classifyPieceResponse(409, """{"received":4096}"""))
        assertEquals(Uploads.PieceResponse.Conflict(0L), Uploads.classifyPieceResponse(409, """{"received":0}"""))
        assertEquals(Uploads.PieceResponse.Conflict(null), Uploads.classifyPieceResponse(409, """{"received":-1}"""))
        assertEquals(Uploads.PieceResponse.Conflict(null), Uploads.classifyPieceResponse(409, """{"error":"already complete"}"""))

        assertEquals(Uploads.PieceResponse.Gone, Uploads.classifyPieceResponse(404, """{"error":"missing"}"""))

        val clientErr = Uploads.classifyPieceResponse(413, """{"error":"chunk too large"}""")
        assertEquals(Uploads.PieceResponse.ClientError("chunk too large"), clientErr)
        assertEquals(Uploads.PieceResponse.ClientError("The hub refused a piece (400)."), Uploads.classifyPieceResponse(400, ""))

        assertEquals(Uploads.PieceResponse.Retryable("try later"), Uploads.classifyPieceResponse(503, """{"error":"try later"}"""))
        assertEquals(Uploads.PieceResponse.Retryable("HTTP 502"), Uploads.classifyPieceResponse(502, ""))
    }

    @Test
    fun cleanAndUniquePath_sanitizesAndDisambiguatesDuplicates() {
        assertEquals("notes.txt", Uploads.clean(" notes.txt "))
        assertEquals("a_b_c", Uploads.clean("a/b\u0000c"))
        assertEquals("_", Uploads.clean("."))
        assertEquals("_", Uploads.clean(".."))

        val seen = HashSet<String>()
        assertEquals("photo.jpg", Uploads.uniquePath("photo.jpg", seen))
        assertEquals("photo (2).jpg", Uploads.uniquePath("photo.jpg", seen))
        assertEquals("photo (3).jpg", Uploads.uniquePath("photo.jpg", seen))
        assertEquals("README", Uploads.uniquePath("README", seen))
        assertEquals("README (2)", Uploads.uniquePath("README", seen))
        assertEquals("sub_clip.mp4", Uploads.uniquePath("sub/clip.mp4", seen))
        assertEquals("sub_clip (2).mp4", Uploads.uniquePath("sub/clip.mp4", seen))
    }

    @Test
    fun jobRecordPersistenceAndStateJson_roundTripAndHandleCorruption() {
        assertNull(Uploads.loadRecord(dir))
        assertEquals("none", Uploads.stateJson(null).getString("state"))
        assertEquals("done", Uploads.stateJson(null, state = "done").getString("state"))

        val job = Uploads.JobRecord(
            source = "imp_1",
            account = "acc_1",
            name = "archive.zip",
            parts = listOf(
                Uploads.PartRecord("content://doc/1", "archive.zip", 10_000L),
                Uploads.PartRecord("content://doc/2", "extra.json", 2_500L),
            ),
            state = "running",
            error = null,
            received = 4_000L,
            picked = listOf("content://doc/1", "content://doc/2"),
            tree = "content://tree/root",
        )
        Uploads.saveRecord(dir, job)
        assertFalse(File(dir, "upload.json.tmp").exists())
        val loaded = Uploads.loadRecord(dir)
        assertEquals(job, loaded)
        assertEquals(12_500L, loaded!!.size)

        // State JSON uses liveReceived when active and supports state overrides.
        val liveState = Uploads.stateJson(loaded, liveReceived = 9_000L)
        assertEquals("upload", liveState.getString("t"))
        assertEquals("running", liveState.getString("state"))
        assertEquals("imp_1", liveState.getString("source"))
        assertEquals("acc_1", liveState.getString("accountId"))
        assertEquals("archive.zip", liveState.getString("name"))
        assertEquals(9_000L, liveState.getLong("received"))
        assertEquals(12_500L, liveState.getLong("size"))
        assertEquals(2, liveState.getInt("files"))
        assertTrue(liveState.isNull("error"))

        val doneState = Uploads.stateJson(loaded.copy(source = null, name = "", error = "disk full"), state = "error")
        assertEquals("error", doneState.getString("state"))
        assertTrue(doneState.isNull("source"))
        assertTrue(doneState.isNull("name"))
        assertEquals("disk full", doneState.getString("error"))

        // Corrupt JSON returns null rather than crashing.
        File(dir, "upload.json").writeText("{broken")
        assertNull(Uploads.loadRecord(dir))
    }

    @Test
    fun createBodyAndMatchPartialId_handleSingleMultiAndPartialResume() {
        val single = Uploads.createBody("acc_1", listOf("export.zip" to 500L))
        assertEquals("acc_1", single.getString("accountId"))
        assertEquals("export.zip", single.getString("name"))
        assertEquals(500L, single.getLong("size"))
        assertFalse(single.has("files"))

        val multi = Uploads.createBody("acc_1", listOf("a/1.json" to 100L, "a/2.json" to 200L))
        assertEquals("acc_1", multi.getString("accountId"))
        assertFalse(multi.has("name"))
        val arr = multi.getJSONArray("files")
        assertEquals(2, arr.length())
        assertEquals("a/2.json", arr.getJSONObject(1).getString("path"))
        assertEquals(200L, arr.getJSONObject(1).getLong("size"))

        val sources = JSONObject().put(
            "sources",
            JSONArray()
                .put(JSONObject().put("id", "imp_done").put("status", "done").put("accountId", "acc_1").put("size", 300).put("files", 2))
                .put(JSONObject().put("id", "imp_other_acc").put("status", "uploading").put("accountId", "acc_2").put("size", 300).put("files", 2))
                .put(JSONObject().put("id", "imp_wrong_files").put("status", "uploading").put("accountId", "acc_1").put("size", 300).put("files", 2))
                .put(JSONObject().put("id", "imp_match").put("status", "uploading").put("accountId", "acc_1").put("size", 300).put("files", 2)),
        ).toString()

        val fetched = ArrayList<String>()
        val matched = Uploads.matchPartialId(sources, "acc_1", listOf("a/1.json" to 100L, "a/2.json" to 200L)) { id ->
            fetched.add(id)
            when (id) {
                "imp_wrong_files" -> """{"files":[{"path":"b/1.json","size":100},{"path":"b/2.json","size":200}]}"""
                "imp_match" -> """{"files":[{"path":"a/1.json","size":100},{"path":"a/2.json","size":200}]}"""
                else -> null
            }
        }
        assertEquals("imp_match", matched)
        assertEquals(listOf("imp_wrong_files", "imp_match"), fetched)

        val none = Uploads.matchPartialId(sources, "acc_1", listOf("a/1.json" to 100L, "a/2.json" to 200L)) { null }
        assertNull(none)
        assertNotNull(Uploads.parseJobRecord("""{"account":"acc_1","name":"n","parts":[],"state":"listing"}"""))
    }
}
