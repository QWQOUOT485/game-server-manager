package com.gsm.mobile.core.network

import com.gsm.mobile.core.crypto.HmacAuthInterceptor
import com.gsm.mobile.core.crypto.LanOnlyHttpInterceptor
import com.gsm.mobile.core.crypto.TlsPinMismatchException
import com.gsm.mobile.core.crypto.TlsPinning
import com.gsm.mobile.core.crypto.UrlValidator
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException

class AuthFailedException(val statusCode: Int, message: String) : IOException(message)
class ApiErrorException(val statusCode: Int, message: String) : IOException(message)

class GsmApiClient(
    private val baseHttpClient: OkHttpClient = OkHttpClient(),
) {
    fun buildClient(
        baseUrl: String,
        pairingKey: String,
        tlsFingerprint: String?,
        connectTimeoutMs: Long = 8_000,
        readTimeoutMs: Long = 15_000,
    ): OkHttpClient {
        val builder = baseHttpClient.newBuilder()
            .connectTimeout(connectTimeoutMs, TimeUnit.MILLISECONDS)
            .readTimeout(readTimeoutMs, TimeUnit.MILLISECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .addInterceptor(LanOnlyHttpInterceptor())
            .addInterceptor(HmacAuthInterceptor({ pairingKey }))

        if (baseUrl.startsWith("https://", ignoreCase = true) && !tlsFingerprint.isNullOrBlank()) {
            TlsPinning.applyPinnedTls(builder, tlsFingerprint)
        }
        return builder.build()
    }

    suspend fun ping(
        baseUrl: String,
        tlsFingerprint: String?,
        connectTimeoutMs: Long = 5_000,
    ): PingResponse = executeJson(
        baseUrl = baseUrl,
        pairingKey = "",
        tlsFingerprint = tlsFingerprint,
        connectTimeoutMs = connectTimeoutMs,
        request = Request.Builder()
            .url("${UrlValidator.normalizeBaseUrl(baseUrl)}/api/v1/agent/ping")
            .get()
            .build(),
        decode = { GsmJson.decodeFromString<PingResponse>(it) },
    )

    suspend fun fetchAgentInfo(
        baseUrl: String,
        pairingKey: String,
        tlsFingerprint: String?,
        connectTimeoutMs: Long = 8_000,
    ): AgentInfoResponse = executeJson(
        baseUrl = baseUrl,
        pairingKey = pairingKey,
        tlsFingerprint = tlsFingerprint,
        connectTimeoutMs = connectTimeoutMs,
        request = Request.Builder()
            .url("${UrlValidator.normalizeBaseUrl(baseUrl)}/api/v1/agent/info?scope=hub")
            .get()
            .build(),
        decode = { GsmJson.decodeFromString<AgentInfoResponse>(it) },
    )

    suspend fun startServer(
        baseUrl: String,
        pairingKey: String,
        tlsFingerprint: String?,
        profileId: String,
    ): ActionSnapshotResponse = executeJson(
        baseUrl = baseUrl,
        pairingKey = pairingKey,
        tlsFingerprint = tlsFingerprint,
        request = Request.Builder()
            .url("${UrlValidator.normalizeBaseUrl(baseUrl)}/api/v1/servers/${encodeSegment(profileId)}/start")
            .post("{}".toRequestBody(JSON_MEDIA))
            .build(),
        decode = { GsmJson.decodeFromString<ActionSnapshotResponse>(it) },
    )

    suspend fun stopServer(
        baseUrl: String,
        pairingKey: String,
        tlsFingerprint: String?,
        profileId: String,
        countdownSec: Int = 10,
        message: String? = null,
    ): ActionSnapshotResponse {
        val bodyJson = GsmJson.encodeToString(StopRequestBody(countdownSec = countdownSec, message = message))
        val timeoutMs = (countdownSec.coerceAtLeast(0) + 120) * 1000L
        return executeJson(
            baseUrl = baseUrl,
            pairingKey = pairingKey,
            tlsFingerprint = tlsFingerprint,
            readTimeoutMs = timeoutMs,
            request = Request.Builder()
                .url("${UrlValidator.normalizeBaseUrl(baseUrl)}/api/v1/servers/${encodeSegment(profileId)}/stop")
                .post(bodyJson.toRequestBody(JSON_MEDIA))
                .build(),
            decode = { GsmJson.decodeFromString<ActionSnapshotResponse>(it) },
        )
    }

    suspend fun restartServer(
        baseUrl: String,
        pairingKey: String,
        tlsFingerprint: String?,
        profileId: String,
        countdownSec: Int = 10,
        message: String? = null,
    ): ActionSnapshotResponse {
        val bodyJson = GsmJson.encodeToString(StopRequestBody(countdownSec = countdownSec, message = message))
        val timeoutMs = (countdownSec.coerceAtLeast(0) + 120) * 1000L
        return executeJson(
            baseUrl = baseUrl,
            pairingKey = pairingKey,
            tlsFingerprint = tlsFingerprint,
            readTimeoutMs = timeoutMs,
            request = Request.Builder()
                .url("${UrlValidator.normalizeBaseUrl(baseUrl)}/api/v1/servers/${encodeSegment(profileId)}/restart")
                .post(bodyJson.toRequestBody(JSON_MEDIA))
                .build(),
            decode = { GsmJson.decodeFromString<ActionSnapshotResponse>(it) },
        )
    }

    suspend fun saveWorld(
        baseUrl: String,
        pairingKey: String,
        tlsFingerprint: String?,
        profileId: String,
    ): SimpleOkResponse = executeJson(
        baseUrl = baseUrl,
        pairingKey = pairingKey,
        tlsFingerprint = tlsFingerprint,
        request = Request.Builder()
            .url("${UrlValidator.normalizeBaseUrl(baseUrl)}/api/v1/servers/${encodeSegment(profileId)}/save")
            .post("{}".toRequestBody(JSON_MEDIA))
            .build(),
        decode = { GsmJson.decodeFromString<SimpleOkResponse>(it) },
    )

    suspend fun fetchConsoleHistory(
        baseUrl: String,
        pairingKey: String,
        tlsFingerprint: String?,
        profileId: String,
        limit: Int = 200,
    ): ConsoleHistoryResponse = executeJson(
        baseUrl = baseUrl,
        pairingKey = pairingKey,
        tlsFingerprint = tlsFingerprint,
        request = Request.Builder()
            .url("${UrlValidator.normalizeBaseUrl(baseUrl)}/api/v1/servers/${encodeSegment(profileId)}/console?limit=$limit")
            .get()
            .build(),
        decode = { GsmJson.decodeFromString<ConsoleHistoryResponse>(it) },
    )

    suspend fun sendCommand(
        baseUrl: String,
        pairingKey: String,
        tlsFingerprint: String?,
        profileId: String,
        command: String,
    ): SimpleOkResponse {
        val lines = command.split(Regex("\\r?\\n")).map { it.trim() }.filter { it.isNotEmpty() }
        val bodyObj = if (lines.size > 1) {
            CommandRequestBody(lines = lines)
        } else {
            CommandRequestBody(command = lines.firstOrNull() ?: command)
        }
        val bodyJson = GsmJson.encodeToString(bodyObj)
        return executeJson(
            baseUrl = baseUrl,
            pairingKey = pairingKey,
            tlsFingerprint = tlsFingerprint,
            request = Request.Builder()
                .url("${UrlValidator.normalizeBaseUrl(baseUrl)}/api/v1/servers/${encodeSegment(profileId)}/command")
                .post(bodyJson.toRequestBody(JSON_MEDIA))
                .build(),
            decode = { GsmJson.decodeFromString<SimpleOkResponse>(it) },
        )
    }

    private suspend fun <T> executeJson(
        baseUrl: String,
        pairingKey: String,
        tlsFingerprint: String?,
        connectTimeoutMs: Long = 8_000,
        readTimeoutMs: Long = 15_000,
        request: Request,
        decode: (String) -> T,
    ): T = withContext(Dispatchers.IO) {
        val client = buildClient(baseUrl, pairingKey, tlsFingerprint, connectTimeoutMs, readTimeoutMs)
        try {
            client.newCall(request).execute().use { res ->
                val rawBody = res.body?.string().orEmpty()
                if (res.code == 401 || res.code == 403) {
                    val errMsg = extractErrorMessage(rawBody) ?: "Authentication failed (${res.code})"
                    throw AuthFailedException(res.code, errMsg)
                }
                if (!res.isSuccessful) {
                    val errMsg = extractErrorMessage(rawBody) ?: "HTTP ${res.code}"
                    throw ApiErrorException(res.code, errMsg)
                }
                decode(rawBody)
            }
        } catch (e: SSLPeerUnverifiedException) {
            throw TlsPinMismatchException(e.message ?: "TLS peer verification failed", e)
        } catch (e: SSLHandshakeException) {
            val pinErr = findTlsPinMismatch(e)
            if (pinErr != null) throw pinErr
            throw e
        } catch (e: Exception) {
            val pinErr = findTlsPinMismatch(e)
            if (pinErr != null) throw pinErr
            throw e
        }
    }

    private fun findTlsPinMismatch(err: Throwable?): TlsPinMismatchException? {
        var cur: Throwable? = err
        var depth = 0
        while (cur != null && depth < 10) {
            if (cur is TlsPinMismatchException) return cur
            cur = cur.cause
            depth++
        }
        return null
    }

    private fun extractErrorMessage(rawBody: String): String? {
        if (rawBody.isBlank()) return null
        return try {
            GsmJson.decodeFromString<SimpleOkResponse>(rawBody).error
        } catch (_: Exception) {
            null
        }
    }

    private fun encodeSegment(segment: String): String {
        return URLEncoder.encode(segment, "UTF-8").replace("+", "%20")
    }

    companion object {
        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()
    }
}
