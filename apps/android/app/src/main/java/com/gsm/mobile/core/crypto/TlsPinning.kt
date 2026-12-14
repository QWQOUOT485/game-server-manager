package com.gsm.mobile.core.crypto

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Locale
import java.util.concurrent.TimeUnit
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSession
import javax.net.ssl.TrustManager
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

data class CertificateProbeResult(
    val sha256Fingerprint: String,
    val subjectDn: String,
    val issuerDn: String,
    val trustedBySystemCa: Boolean,
)

class TlsPinMismatchException(message: String, cause: Throwable? = null) :
    CertificateException(message, cause)

object TlsPinning {
    fun sha256Fingerprint(cert: X509Certificate): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(cert.encoded)
        return digest.joinToString(":") { "%02X".format(Locale.US, it) }
    }

    fun normalizeFingerprint(raw: String): String {
        return raw.replace(Regex("[^0-9a-fA-F]"), "").uppercase(Locale.US)
    }

    fun constantTimeEquals(a: String, b: String): Boolean {
        val na = normalizeFingerprint(a)
        val nb = normalizeFingerprint(b)
        if (na.isEmpty() || na.length != nb.length) return false
        return MessageDigest.isEqual(na.toByteArray(Charsets.UTF_8), nb.toByteArray(Charsets.UTF_8))
    }

    fun createPinnedTrustManager(pinnedSha256: String): X509TrustManager {
        val expected = normalizeFingerprint(pinnedSha256)
        require(expected.length == 64) { "Invalid SHA-256 fingerprint length" }

        return object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>, authType: String) {
                throw CertificateException("Client certificates are not supported")
            }

            override fun checkServerTrusted(chain: Array<out X509Certificate>, authType: String) {
                val leaf = chain.firstOrNull()
                    ?: throw TlsPinMismatchException("Server presented an empty certificate chain")
                val actual = sha256Fingerprint(leaf)
                if (!constantTimeEquals(actual, expected)) {
                    throw TlsPinMismatchException(
                        "TLS certificate fingerprint mismatch: expected $pinnedSha256, got $actual"
                    )
                }
            }

            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }
    }

    fun applyPinnedTls(builder: OkHttpClient.Builder, pinnedSha256: String): OkHttpClient.Builder {
        val tm = createPinnedTrustManager(pinnedSha256)
        val sslContext = SSLContext.getInstance("TLS")
        sslContext.init(null, arrayOf<TrustManager>(tm), SecureRandom())
        val expected = normalizeFingerprint(pinnedSha256)
        val verifier = HostnameVerifier { _: String, session: SSLSession ->
            val leaf = session.peerCertificates.firstOrNull() as? X509Certificate ?: return@HostnameVerifier false
            constantTimeEquals(sha256Fingerprint(leaf), expected)
        }
        return builder
            .sslSocketFactory(sslContext.socketFactory, tm)
            .hostnameVerifier(verifier)
    }

    /**
     * One-shot unauthenticated TLS handshake used ONLY during initial node pairing
     * so the user can inspect and explicitly confirm the server's SHA-256 certificate
     * fingerprint (TOFU) before saving the node.
     */
    suspend fun probeCertificate(httpsBaseUrl: String): CertificateProbeResult = withContext(Dispatchers.IO) {
        var capturedLeaf: X509Certificate? = null
        var systemTrusted = false

        val systemTmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply {
            init(null as java.security.KeyStore?)
        }
        val systemTm = systemTmf.trustManagers.filterIsInstance<X509TrustManager>().firstOrNull()

        val probeTm = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>, authType: String) = Unit
            override fun checkServerTrusted(chain: Array<out X509Certificate>, authType: String) {
                val leaf = chain.firstOrNull()
                    ?: throw CertificateException("Empty server certificate chain")
                capturedLeaf = leaf
                systemTrusted = try {
                    systemTm?.checkServerTrusted(chain, authType)
                    true
                } catch (_: Exception) {
                    false
                }
            }

            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }

        val sslContext = SSLContext.getInstance("TLS")
        sslContext.init(null, arrayOf<TrustManager>(probeTm), SecureRandom())

        val client = OkHttpClient.Builder()
            .connectTimeout(5, TimeUnit.SECONDS)
            .readTimeout(5, TimeUnit.SECONDS)
            .sslSocketFactory(sslContext.socketFactory, probeTm)
            .hostnameVerifier { _, _ -> true }
            .build()

        val pingUrl = "${UrlValidator.normalizeBaseUrl(httpsBaseUrl)}/api/v1/agent/ping"
        val req = Request.Builder().url(pingUrl).get().build()
        client.newCall(req).execute().use { /* handshake completed */ }

        val leaf = capturedLeaf ?: throw CertificateException("No certificate captured from server")
        CertificateProbeResult(
            sha256Fingerprint = sha256Fingerprint(leaf),
            subjectDn = leaf.subjectX500Principal.name,
            issuerDn = leaf.issuerX500Principal.name,
            trustedBySystemCa = systemTrusted,
        )
    }
}
