package com.gsm.mobile.core.update

import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.security.MessageDigest
import java.util.Locale

class AppUpdaterTest {
    private lateinit var server: MockWebServer
    private lateinit var tempDir: File

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        tempDir = Files.createTempDirectory("gsm-updater-test").toFile()
    }

    @After
    fun tearDown() {
        server.shutdown()
        tempDir.deleteRecursively()
    }

    private fun sha256Hex(bytes: ByteArray): String {
        return MessageDigest.getInstance("SHA-256").digest(bytes)
            .joinToString("") { "%02x".format(Locale.US, it) }
    }

    @Test
    fun `compareSemver compares versions accurately`() {
        assertTrue(AppUpdater.compareSemver("0.6.5", "0.6.6") < 0)
        assertTrue(AppUpdater.compareSemver("0.6.6", "v0.6.6") == 0)
        assertTrue(AppUpdater.compareSemver("0.6.6", "0.10.0") < 0)
        assertTrue(AppUpdater.compareSemver("1.0.0", "0.9.9") > 0)
    }

    @Test
    fun `checkForUpdate and downloadAndVerifyApk succeed with matching SHA256`() = runTest {
        val apkBytes = "FAKE-APK-BINARY-PAYLOAD-066".toByteArray(Charsets.UTF_8)
        val apkHash = sha256Hex(apkBytes)
        val baseUrl = server.url("/").toString().trimEnd('/')

        server.enqueue(
            MockResponse().setBody(
                """
                {
                  "tag_name": "v0.6.6",
                  "html_url": "https://github.com/QWQOUOT485/game-server-manager/releases/tag/v0.6.6",
                  "body": "Master Hub + Self Updater",
                  "assets": [
                    {"name": "GSM-Mobile-0.6.6.apk", "size": ${apkBytes.size}, "browser_download_url": "$baseUrl/dl/GSM-Mobile-0.6.6.apk"},
                    {"name": "SHA256SUMS.txt", "size": 128, "browser_download_url": "$baseUrl/dl/SHA256SUMS.txt"}
                  ]
                }
                """.trimIndent()
            )
        )
        server.enqueue(MockResponse().setBody(String(apkBytes, Charsets.UTF_8)))
        server.enqueue(MockResponse().setBody("$apkHash  GSM-Mobile-0.6.6.apk\n"))

        val updater = AppUpdater()
        val info = updater.checkForUpdate(currentVersion = "0.6.5", apiBaseUrl = baseUrl)
        assertTrue(info.hasUpdate)
        assertEquals("0.6.6", info.latestVersion)
        assertEquals("GSM-Mobile-0.6.6.apk", info.apkAssetName)

        val downloaded = updater.downloadAndVerifyApk(tempDir, info)
        assertTrue(downloaded.exists())
        assertEquals(apkHash, sha256Hex(downloaded.readBytes()))
    }

    @Test(expected = SecurityException::class)
    fun `downloadAndVerifyApk rejects tampered APK when SHA256 mismatches`() = runTest {
        val apkBytes = "TAMPERED-APK".toByteArray(Charsets.UTF_8)
        val wrongHash = "0".repeat(64)
        val baseUrl = server.url("/").toString().trimEnd('/')

        server.enqueue(MockResponse().setBody(String(apkBytes, Charsets.UTF_8)))
        server.enqueue(MockResponse().setBody("$wrongHash  GSM-Mobile-0.6.6.apk\n"))

        val updater = AppUpdater()
        val info = AppUpdateInfo(
            hasUpdate = true,
            currentVersion = "0.6.5",
            latestVersion = "0.6.6",
            releaseNotes = "",
            releaseUrl = "",
            apkAssetName = "GSM-Mobile-0.6.6.apk",
            apkDownloadUrl = "$baseUrl/dl/GSM-Mobile-0.6.6.apk",
            apkSizeBytes = apkBytes.size.toLong(),
            sha256SumsUrl = "$baseUrl/dl/SHA256SUMS.txt",
        )

        val result = updater.downloadAndVerifyApk(tempDir, info)
        assertFalse(result.exists())
    }
}
