package app.ownremote.client

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class RemoteFileBrowserTest {
    @get:Rule val temp = TemporaryFolder()
    private val epoch = "b".repeat(32)
    private val nextEpoch = "c".repeat(32)
    private val entry = RemoteFileEntry("d".repeat(32), "照片.jpg", false, 16)
    private var token = 0
    private var route = true
    private val sent = mutableListOf<JSONObject>()
    private val changes = mutableListOf<Boolean>()
    private val scheduled = linkedMapOf<Runnable, Long>()
    private val browser = RemoteFileBrowser(
        ready = { route }, send = { sent.add(it) }, token = { (++token).toString(16).padStart(32, '0') },
        later = { action, delay -> scheduled[action] = delay },
        remove = { scheduled.remove(it) },
        changed = { changes.add(it) },
    )

    @Test
    fun handshakesOnlyOnVerifiedRouteAndResetsOnDisableOrReentry() {
        route = false
        browser.refresh()
        receive("browse-state", state(epoch))
        assertFalse(browser.available())
        assertTrue(sent.isEmpty())
        route = true
        browser.refresh()
        assertEquals("browse-hello", sent.single().opt("type"))
        assertEquals(1, sent.single().opt("v"))
        receive("browse-state", state(epoch))
        assertTrue(browser.available())
        assertTrue(scheduled.isEmpty())
        receive("browse-state", JSONObject().put("enabled", false))
        assertFalse(browser.available())
        assertEquals(listOf(true, false), changes)
        receive("browse-state", state(nextEpoch))
        assertTrue(browser.available())
        route = false
        browser.refresh()
        assertFalse(browser.available())
        route = true
        browser.refresh()
        assertEquals(listOf("browse-hello", "browse-hello"), sent.map { it.opt("type") })
    }

    @Test
    fun bindsListResultsAndAllowsSparsePagesOnEachFilter() {
        browser.refresh()
        receive("browse-state", state(epoch))
        val results = mutableListOf<RemoteFilePage?>()
        browser.list("", RemoteFileFilter.PHOTOS, 0) { results.add(it) }
        val request = sent.last()
        assertEquals("browse-list", request.opt("type"))
        assertEquals("photos", request.opt("filter"))
        assertEquals("", request.opt("folder"))
        assertEquals(0, request.opt("offset"))
        val page = page(JSONArray(), 60).put("request", request.opt("request"))
        receive("browse-list-result", page.put("epoch", nextEpoch))
        assertTrue(results.isEmpty())
        receive("browse-list-result", page.put("epoch", epoch))
        assertEquals(listOf(RemoteFilePage(emptyList(), 60)), results)
        browser.list(entry.id, RemoteFileFilter.VIDEOS, 60) { results.add(it) }
        assertEquals("videos", sent.last().opt("filter"))
        assertEquals(60, sent.last().opt("offset"))
        assertEquals(10_000L, scheduled.values.single())
        scheduled.keys.single().run()
        assertNull(results.last())
    }

    @Test
    fun onlyExactCorrelatedOfferCanContinueIntoFileReceiver() {
        browser.refresh()
        receive("browse-state", state(epoch))
        val downloads = mutableListOf<Boolean>()
        browser.download(entry) { downloads.add(it) }
        val request = sent.last()
        assertEquals("browse-download", request.opt("type"))
        assertEquals(60_000L, scheduled.values.single())
        val fileId = "abcdefghijklmnopqrstuw"
        val offer = JSONObject().put("type", "offer").put("browseEpoch", epoch).put("browseRequest", request.opt("request"))
        assertFalse(browser.acceptsOffer(offer.with("browseEpoch", nextEpoch), fileId, entry.name, entry.size))
        assertFalse(browser.acceptsOffer(offer.with("browseRequest", entry.id), fileId, entry.name, entry.size))
        assertFalse(browser.acceptsOffer(offer, fileId, "其他文件.jpg", entry.size))
        assertFalse(browser.acceptsOffer(offer, fileId, entry.name, 17))
        assertTrue(downloads.isEmpty())
        assertTrue(browser.acceptsOffer(offer, fileId, entry.name, entry.size))
        assertEquals(listOf(true), downloads)
        assertFalse(browser.acceptsOffer(offer, fileId, entry.name, entry.size))
        assertTrue(scheduled.isEmpty())

        browser.download(entry) { downloads.add(it) }
        receive("browse-state", state(nextEpoch))
        assertEquals(listOf(true, false), downloads)
        assertEquals(listOf(true, false, true), changes)
        browser.download(entry) { downloads.add(it) }
        val newRequest = sent.last().getString("request")
        val laterOffer = offer.with("browseEpoch", nextEpoch).with("browseRequest", newRequest)
        assertFalse(browser.acceptsOffer(laterOffer, fileId, entry.name, entry.size))
        assertTrue(browser.acceptsOffer(laterOffer, "abcdefghijklmnopqrstuv", entry.name, entry.size))
    }

    @Test
    fun validatesPageBoundsAndRetainsOversizeWindowsFilesAsReadOnlyRows() {
        val oversized = file("片段.mp4", 65L * 1024 * 1024 * 1024)
        val valid = readRemoteFilePage(page(JSONArray().put(oversized), null), 0)
        assertNotNull(valid)
        assertFalse(valid!!.entries.single().downloadable)
        assertNull(readRemoteFilePage(page(JSONArray().put(file("../越界.mp4", 3)), null), 0))
        assertNull(readRemoteFilePage(page(JSONArray().put(oversized).put(oversized), null), 0))
        assertNull(readRemoteFilePage(page(JSONArray(), 61), 0))
        assertNull(readRemoteFilePage(page(JSONArray(), 9_999), 9_999))
        assertNull(readRemoteFilePage(page(JSONArray(), 10_001), 9_999))
        browser.refresh()
        receive("browse-state", state(epoch))
        val result = mutableListOf<Boolean>()
        browser.download(valid.entries.single()) { result.add(it) }
        assertEquals(listOf(false), result)
        assertEquals(1, sent.size)
    }

    @Test
    fun browseFileNeedsAnExactPostResumeAdmissionEvenForCompleteLocalCache() {
        val id = "abcdefghijklmnopqrstuw"
        val gate = BrowseDownloadAdmission(id, epoch)
        val ack = JSONObject().put("type", "browse-resume-ok").put("id", id).put("v", 1)
        assertFalse(gate.admitted)
        assertFalse(gate.acknowledge(ack, true))
        assertTrue(gate.beginResume())
        assertFalse(gate.beginResume())
        assertFalse(gate.acknowledge(ack.with("id", "other-file"), true))
        assertFalse(gate.acknowledge(JSONObject(ack.toString()).put("v", 2), true))
        assertFalse(gate.acknowledge(ack, false))
        assertFalse(gate.admitted)
        assertTrue(gate.acknowledge(ack, true))
        assertTrue(gate.admitted)
        assertFalse(gate.acknowledge(ack, true))
    }

    @Test
    fun revocationBeforeAdmissionRejectsLateAcknowledgements() {
        val gatedFile = BrowseDownloadAdmission(entry.id, epoch)
        assertTrue(gatedFile.beginResume())
        gatedFile.close()
        assertFalse(gatedFile.admitted)
        assertFalse(gatedFile.acknowledge(JSONObject().put("id", entry.id).put("v", 1), true))
    }

    @Test
    fun previewRequiresCapabilityAndSeparatelyBindsOfferPurpose() {
        browser.refresh()
        receive("browse-state", state(epoch))
        val results = mutableListOf<Boolean>()
        browser.download(entry, preview = true) { results.add(it) }
        assertFalse(browser.canPreview())
        assertEquals(listOf(false), results)
        assertEquals(1, sent.size)
        receive("browse-state", state(nextEpoch).put("preview", true))
        assertTrue(browser.canPreview())
        browser.download(entry, preview = true) { results.add(it) }
        val request = sent.last()
        assertEquals("browse-preview", request.opt("type"))
        val reply = JSONObject().put("browseEpoch", nextEpoch).put("browseRequest", request.opt("request"))
        val previewId = "abcdefghijklmnopqrstuw"
        assertFalse(browser.acceptsOffer(reply, previewId, entry.name, entry.size))
        assertTrue(browser.acceptsOffer(reply.put("browsePurpose", "preview"), previewId, entry.name, entry.size))
        assertEquals(listOf(false, true), results)

        browser.download(entry) { results.add(it) }
        val downloadRequest = sent.last()
        assertEquals("browse-download", downloadRequest.opt("type"))
        reply.put("browseRequest", downloadRequest.opt("request"))
        assertFalse(browser.acceptsOffer(reply, "abcdefghijklmnopqrstuv", entry.name, entry.size))
        reply.remove("browsePurpose")
        assertTrue(browser.acceptsOffer(reply, "abcdefghijklmnopqrstuv", entry.name, entry.size))
    }

    @Test
    fun previewsOnlyAllowedMediaAndBoundsRasterBeforeDecode() {
        assertEquals(RemotePreviewKind.VIDEO, remotePreviewKind("sample.WEBM"))
        assertEquals(RemotePreviewKind.IMAGE, remotePreviewKind("sample.JPEG"))
        assertNull(remotePreviewKind("sample.svg"))
        assertNull(entry.copy(size = folderMaxFileBytes + 1).previewKind())
        assertEquals(4, previewImageSample(8000, 4000))
        assertEquals(1, previewImageSample(1, 1))
        assertNull(previewImageSample(16_384, 16_384))
        assertNull(previewImageSample(Int.MAX_VALUE, 2))
        assertTrue(isPreviewVideoContainer(byteArrayOf(0, 0, 0, 24) + "ftyp".toByteArray()))
        assertTrue(isPreviewVideoContainer(byteArrayOf(0x1a, 0x45, 0xdf.toByte(), 0xa3.toByte(), 0, 0, 0, 0)))
        assertFalse(isPreviewVideoContainer("#EXTM3U\n".toByteArray()))
    }

    @Test
    fun startupSweepRemovesOnlyAppOwnedPreviewFilesRegardlessOfAge() {
        val cache = temp.root
        assertTrue(RemotePreviewCache.removeAbandoned(cache))
        val directory = RemotePreviewCache.directory(cache)
        assertTrue(directory.mkdir())
        val recent = RemotePreviewCache.newFile(directory).apply { writeText("recent") }
        val older = RemotePreviewCache.newFile(directory).apply { writeText("old"); setLastModified(1L) }
        val namedDirectory = RemotePreviewCache.newFile(directory)
        assertTrue(namedDirectory.mkdir())
        val unrelated = File(directory, "preview-unrelated.part").apply { writeText("preserve") }
        val elsewhere = RemotePreviewCache.newFile(cache).apply { writeText("outside private preview subdir") }
        assertTrue(RemotePreviewCache.removeAbandoned(cache))
        assertFalse(recent.exists())
        assertFalse(older.exists())
        assertTrue(namedDirectory.isDirectory)
        assertTrue(unrelated.isFile)
        assertTrue(elsewhere.isFile)
    }

    private fun receive(type: String, event: JSONObject) {
        event.put("v", 1)
        browser.receive(type, event, event.toString().toByteArray().size)
    }

    private fun state(value: String) = JSONObject().put("enabled", true).put("epoch", value)

    private fun file(name: String, size: Long) = JSONObject().put("id", entry.id)
        .put("name", name).put("kind", "file").put("size", size)

    private fun page(entries: JSONArray, nextOffset: Int?) = JSONObject().put("ok", true).put("entries", entries)
        .put("nextOffset", nextOffset ?: JSONObject.NULL)

    private fun JSONObject.with(key: String, value: String) = JSONObject(toString()).put(key, value)
}
