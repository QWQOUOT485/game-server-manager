package com.gsm.mobile.core.crypto

import okhttp3.Interceptor
import okhttp3.Response
import java.security.SecureRandom
import java.util.Locale
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

object HmacSigner {
    private const val ALGORITHM = "HmacSHA256"
    private val secureRandom = SecureRandom()

    fun normalizePairingKey(raw: String): String = raw.trim().uppercase(Locale.US)

    fun sign(
        pairingKey: String,
        method: String,
        pathWithQuery: String,
        timestampMs: String,
        nonce: String,
    ): String {
        val canonical = "${method.uppercase(Locale.US)}\n$pathWithQuery\n$timestampMs\n$nonce"
        val normalizedKey = normalizePairingKey(pairingKey)
        val mac = Mac.getInstance(ALGORITHM)
        mac.init(SecretKeySpec(normalizedKey.toByteArray(Charsets.UTF_8), ALGORITHM))
        val digest = mac.doFinal(canonical.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(Locale.US, it) }
    }

    fun generateNonce(): String {
        val bytes = ByteArray(16)
        secureRandom.nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(Locale.US, it) }
    }
}

class HmacAuthInterceptor(
    private val pairingKeyProvider: () -> String,
    private val clockMs: () -> Long = { System.currentTimeMillis() },
    private val nonceGenerator: () -> String = { HmacSigner.generateNonce() },
) : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val original = chain.request()
        val path = original.url.encodedPath
        if (path == "/api/v1/agent/ping") {
            return chain.proceed(original)
        }
        val query = original.url.encodedQuery
        val pathWithQuery = if (!query.isNullOrEmpty()) "$path?$query" else path
        val ts = clockMs().toString()
        val nonce = nonceGenerator()
        val key = HmacSigner.normalizePairingKey(pairingKeyProvider())
        val sig = HmacSigner.sign(key, original.method, pathWithQuery, ts, nonce)

        val signed = original.newBuilder()
            .removeHeader("Authorization")
            .header("X-GSM-Auth-Ts", ts)
            .header("X-GSM-Auth-Nonce", nonce)
            .header("X-GSM-Auth-Sig", sig)
            .build()
        return chain.proceed(signed)
    }
}
