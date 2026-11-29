package app.ownremote.client

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test
import java.io.IOException

class AppUpdateTest {
    private fun release(version: String, digest: String = "sha256:" + "a".repeat(64)): JSONObject {
        val name = "Own-Remote-$version-android-arm64.apk"
        return JSONObject().put("tag_name", "v$version").put("draft", false).put("prerelease", false)
            .put("assets", JSONArray().put(JSONObject().put("name", name).put("size", 2048)
                .put("state", "uploaded").put("digest", digest)
                .put("browser_download_url", "https://github.com/dc114154qq/own-remote/releases/download/v$version/$name")))
    }

    @Test
    fun comparesNumericVersionsAndAcceptsOnlyVerifiedReleaseMetadata() {
        assertEquals("1.10.0", androidReleaseOffer(release("1.10.0"), "1.9.0")?.version)
        assertNull(androidReleaseOffer(release("1.9.0"), "1.9.0"))
        assertNull(androidReleaseOffer(release("1.9.0"), "2.0.0"))
        assertThrows(IOException::class.java) { androidReleaseOffer(release("1.10.0", "missing"), "1.9.0") }
        assertThrows(IOException::class.java) {
            androidReleaseOffer(release("1.10.0").put("prerelease", true), "1.9.0")
        }
    }
}
