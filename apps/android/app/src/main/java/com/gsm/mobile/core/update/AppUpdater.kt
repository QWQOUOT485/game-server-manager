package com.gsm.mobile.core.update

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import com.gsm.mobile.BuildConfig
import com.gsm.mobile.core.network.GsmJson
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.TimeUnit

data class AppUpdateInfo(
    val hasUpdate: Boolean,
    val currentVersion: String,
    val latestVersion: String,
    val releaseNotes: String,
    val releaseUrl: String,
    val apkAssetName: String? = null,
    val apkDownloadUrl: String? = null,
    val apkSizeBytes: Long = 0L,
    val sha256SumsUrl: String? = null,
)

@Serializable
private data class GitHubReleaseAsset(
    val name: String = "",
    val size: Long = 0L,
    @SerialName("browser_download_url")
    val browserDownloadUrl: String = "",
)

@Serializable
private data class GitHubReleaseResponse(
    @SerialName("tag_name")
    val tagName: String = "",
    @SerialName("html_url")
    val htmlUrl: String = "",
    val body: String = "",
    val assets: List<GitHubReleaseAsset> = emptyList(),
)

class AppUpdater(
    private val httpClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .followRedirects(true)
        .build(),
) {
    suspend fun checkForUpdate(
        currentVersion: String = BuildConfig.VERSION_NAME,
        repo: String = DEFAULT_REPO,
        apiBaseUrl: String = DEFAULT_GITHUB_API,
    ): AppUpdateInfo = withContext(Dispatchers.IO) {
        val base = apiBaseUrl.trimEnd('/')
        val req = Request.Builder()
            .url("$base/repos/$repo/releases/latest")
            .header("Accept", "application/vnd.github+json")
            .header("User-Agent", "GSM-Mobile/$currentVersion")
            .get()
            .build()

        val release = httpClient.newCall(req).execute().use { res ->
            if (!res.isSuccessful) {
                throw IOException("GitHub API HTTP ${res.code}")
            }
            val raw = res.body?.string().orEmpty()
            GsmJson.decodeFromString<GitHubReleaseResponse>(raw)
        }

        val latestClean = normalizeVersion(release.tagName)
        val currentClean = normalizeVersion(currentVersion)
        val hasUpdate = latestClean.isNotEmpty() && compareSemver(currentClean, latestClean) < 0

        val apkAsset = release.assets.firstOrNull {
            it.name.endsWith(".apk", ignoreCase = true) && it.name.contains("GSM-Mobile", ignoreCase = true)
        } ?: release.assets.firstOrNull { it.name.endsWith(".apk", ignoreCase = true) }

        val sumsAsset = release.assets.firstOrNull {
            it.name.equals("SHA256SUMS.txt", ignoreCase = true)
        }

        AppUpdateInfo(
            hasUpdate = hasUpdate,
            currentVersion = currentClean,
            latestVersion = latestClean.ifEmpty { currentClean },
            releaseNotes = release.body.trim(),
            releaseUrl = release.htmlUrl.ifBlank { "https://github.com/$repo/releases/latest" },
            apkAssetName = apkAsset?.name,
            apkDownloadUrl = apkAsset?.browserDownloadUrl,
            apkSizeBytes = apkAsset?.size ?: 0L,
            sha256SumsUrl = sumsAsset?.browserDownloadUrl,
        )
    }

    suspend fun downloadAndVerifyApk(
        cacheDir: File,
        update: AppUpdateInfo,
        onProgress: (downloadedBytes: Long, totalBytes: Long) -> Unit = { _, _ -> },
    ): File = withContext(Dispatchers.IO) {
        val url = update.apkDownloadUrl ?: throw IOException("No APK download URL in release")
        val assetName = (update.apkAssetName ?: "GSM-Mobile-${update.latestVersion}.apk")
            .replace(Regex("[^a-zA-Z0-9._-]"), "_")
        val updatesDir = File(cacheDir, "updates").apply { mkdirs() }
        // Clean previous cached APKs
        updatesDir.listFiles()?.forEach { old ->
            if (old.isFile && old.name != assetName) old.delete()
        }
        val destFile = File(updatesDir, assetName)
        val partFile = File(updatesDir, "$assetName.part")

        val sumsUrl = update.sha256SumsUrl
        if (sumsUrl.isNullOrBlank()) {
            throw SecurityException("Release is missing SHA256SUMS.txt; refusing unverified APK install")
        }

        val req = Request.Builder()
            .url(url)
            .header("User-Agent", "GSM-Mobile/${update.currentVersion}")
            .get()
            .build()

        try {
            val actualSha256: String = httpClient.newCall(req).execute().use { res ->
                if (!res.isSuccessful) {
                    throw IOException("APK download failed (HTTP ${res.code})")
                }
                val body = res.body ?: throw IOException("Empty APK response body")
                val total = body.contentLength().takeIf { it > 0L } ?: update.apkSizeBytes
                val digest = MessageDigest.getInstance("SHA-256")
                var downloaded = 0L
                val buf = ByteArray(16 * 1024)
                body.byteStream().use { input ->
                    FileOutputStream(partFile).use { output ->
                        while (true) {
                            val read = input.read(buf)
                            if (read <= 0) break
                            output.write(buf, 0, read)
                            digest.update(buf, 0, read)
                            downloaded += read
                            onProgress(downloaded, total)
                        }
                        output.flush()
                    }
                }
                digest.digest().joinToString("") { "%02x".format(Locale.US, it) }
            }

            val sumsReq = Request.Builder()
                .url(sumsUrl)
                .header("User-Agent", "GSM-Mobile/${update.currentVersion}")
                .get()
                .build()
            val sumsText = httpClient.newCall(sumsReq).execute().use { res ->
                if (!res.isSuccessful) throw IOException("Failed to fetch SHA256SUMS.txt (HTTP ${res.code})")
                res.body?.string().orEmpty()
            }
            val map = parseSha256Sums(sumsText)
            val expected = map[update.apkAssetName] ?: map[assetName]
                ?: throw SecurityException("SHA256SUMS.txt has no checksum entry for $assetName")
            if (!expected.equals(actualSha256, ignoreCase = true)) {
                throw SecurityException("APK SHA-256 verification failed")
            }

            if (destFile.exists()) destFile.delete()
            if (!partFile.renameTo(destFile)) {
                partFile.copyTo(destFile, overwrite = true)
                partFile.delete()
            }
            destFile
        } catch (t: Throwable) {
            partFile.delete()
            throw t
        }
    }

    companion object {
        const val DEFAULT_REPO = "QWQOUOT485/game-server-manager"
        const val DEFAULT_GITHUB_API = "https://api.github.com"

        fun normalizeVersion(raw: String): String {
            return raw.trim().removePrefix("v").removePrefix("V")
        }

        fun compareSemver(current: String, latest: String): Int {
            fun parse(raw: String): Pair<List<Int>, List<String>> {
                val clean = normalizeVersion(raw).substringBefore('+')
                val dashIdx = clean.indexOf('-')
                val core = if (dashIdx >= 0) clean.substring(0, dashIdx) else clean
                val pre = if (dashIdx >= 0) clean.substring(dashIdx + 1) else ""
                val nums = core.split('.').map { it.toIntOrNull() ?: 0 }
                val preParts = if (pre.isBlank()) emptyList() else pre.split('.')
                return nums to preParts
            }

            val (curNums, curPre) = parse(current)
            val (latNums, latPre) = parse(latest)
            val maxCore = maxOf(curNums.size, latNums.size, 3)
            for (i in 0 until maxCore) {
                val a = curNums.getOrElse(i) { 0 }
                val b = latNums.getOrElse(i) { 0 }
                if (a != b) return a.compareTo(b)
            }
            if (curPre.isEmpty() && latPre.isEmpty()) return 0
            if (curPre.isEmpty()) return 1 // release > prerelease
            if (latPre.isEmpty()) return -1
            val maxPre = maxOf(curPre.size, latPre.size)
            for (i in 0 until maxPre) {
                if (i >= curPre.size) return -1
                if (i >= latPre.size) return 1
                val pa = curPre[i]
                val pb = latPre[i]
                val na = pa.toIntOrNull()
                val nb = pb.toIntOrNull()
                val cmp = when {
                    na != null && nb != null -> na.compareTo(nb)
                    na != null -> -1 // numeric < non-numeric per SemVer 2.0
                    nb != null -> 1
                    else -> pa.compareTo(pb)
                }
                if (cmp != 0) return cmp
            }
            return 0
        }

        fun parseSha256Sums(content: String): Map<String, String> {
            val map = mutableMapOf<String, String>()
            content.lineSequence().forEach { line ->
                val trimmed = line.trim()
                if (trimmed.isEmpty() || trimmed.startsWith("#")) return@forEach
                val match = Regex("^([a-fA-F0-9]{64})\\s+\\*?(.+)$").matchEntire(trimmed) ?: return@forEach
                val hash = match.groupValues[1].lowercase(Locale.US)
                val file = match.groupValues[2].trim()
                map[file] = hash
            }
            return map
        }

        fun canInstallPackages(context: Context): Boolean {
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.packageManager.canRequestPackageInstalls()
            } else {
                true
            }
        }

        fun createUnknownSourcesIntent(context: Context): Intent {
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:${context.packageName}")
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            } else {
                Intent(Settings.ACTION_SECURITY_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        }

        fun createInstallIntent(context: Context, apkFile: File): Intent {
            val uri = FileProvider.getUriForFile(
                context,
                "${context.packageName}.fileprovider",
                apkFile
            )
            return Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
        }
    }
}
