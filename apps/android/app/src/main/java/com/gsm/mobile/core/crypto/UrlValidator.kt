package com.gsm.mobile.core.crypto

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.Response
import java.io.IOException
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.util.Locale

class InsecureWanHttpException(message: String) : IOException(message)

object UrlValidator {
    fun normalizeBaseUrl(raw: String): String {
        val trimmed = raw.trim().trimEnd('/')
        val parsed = trimmed.toHttpUrlOrNull()
            ?: throw IllegalArgumentException("Invalid URL format: $raw")
        if (parsed.scheme != "http" && parsed.scheme != "https") {
            throw IllegalArgumentException("Only http:// or https:// URLs are supported")
        }
        val formattedHost = if (parsed.host.contains(':')) "[${parsed.host}]" else parsed.host
        return "${parsed.scheme}://$formattedHost:${parsed.port}"
    }

    fun normalizeUserUrl(
        raw: String,
        defaultScheme: String,
        defaultPort: Int = 3456,
    ): String {
        val trimmed = raw.trim().trimEnd('/')
        require(trimmed.isNotEmpty()) { "URL cannot be empty" }
        val hasScheme = trimmed.contains("://")
        val withScheme = if (hasScheme) trimmed else "$defaultScheme://$trimmed"
        val parsed = withScheme.toHttpUrlOrNull()
            ?: throw IllegalArgumentException("Invalid URL format: $raw")
        if (parsed.scheme != "http" && parsed.scheme != "https") {
            throw IllegalArgumentException("Only http:// or https:// URLs are supported")
        }
        validateUrlSecurity(parsed)

        val authority = withScheme
            .substringAfter("://")
            .substringBefore('/')
            .substringBefore('?')
            .substringBefore('#')
            .substringAfterLast('@')
        val hostPart = if (authority.startsWith("[")) {
            authority.substringAfter("]")
        } else {
            authority
        }
        val hasExplicitPort = hostPart.contains(':')
        val finalPort = when {
            hasExplicitPort -> parsed.port
            !hasScheme && defaultPort > 0 -> defaultPort
            else -> parsed.port
        }
        val formattedHost = if (parsed.host.contains(':')) "[${parsed.host}]" else parsed.host
        val isStandardPort = (parsed.scheme == "http" && finalPort == 80) ||
            (parsed.scheme == "https" && finalPort == 443)
        return if (hasScheme && !hasExplicitPort && isStandardPort) {
            "${parsed.scheme}://$formattedHost"
        } else {
            "${parsed.scheme}://$formattedHost:$finalPort"
        }
    }

    fun isPrivateLanHost(rawHost: String): Boolean {
        val host = rawHost.trim().trim('[', ']').lowercase(Locale.US)
        if (host.isEmpty()) return false
        if (host == "localhost" || host.endsWith(".local")) return true

        val ipv4Bytes = parseLiteralIpv4(host)
        if (ipv4Bytes != null) {
            return isPrivateIpv4(ipv4Bytes)
        }

        if (host.contains(':')) {
            return try {
                val addr = InetAddress.getByName(host)
                if (addr is Inet6Address) {
                    val b = addr.address
                    val isLoopback = addr.isLoopbackAddress
                    val isLinkLocal = addr.isLinkLocalAddress
                    val isUniqueLocal = (b[0].toInt() and 0xfe) == 0xfc // fc00::/7
                    isLoopback || isLinkLocal || isUniqueLocal
                } else {
                    false
                }
            } catch (_: Exception) {
                false
            }
        }
        return false
    }

    fun validateUrlSecurity(url: HttpUrl) {
        if (url.scheme.equals("http", ignoreCase = true) && !isPrivateLanHost(url.host)) {
            throw InsecureWanHttpException(
                "Plaintext HTTP is only allowed on private LAN addresses; use HTTPS for WAN (${url.host})."
            )
        }
    }

    private fun parseLiteralIpv4(host: String): ByteArray? {
        val parts = host.split('.')
        if (parts.size != 4) return null
        val out = ByteArray(4)
        for (i in 0 until 4) {
            val n = parts[i].toIntOrNull() ?: return null
            if (n < 0 || n > 255) return null
            out[i] = n.toByte()
        }
        return out
    }

    private fun isPrivateIpv4(b: ByteArray): Boolean {
        val b0 = b[0].toInt() and 0xff
        val b1 = b[1].toInt() and 0xff
        return when {
            b0 == 127 -> true // 127.0.0.0/8 loopback
            b0 == 10 -> true // 10.0.0.0/8 RFC1918
            b0 == 172 && b1 in 16..31 -> true // 172.16.0.0/12 RFC1918
            b0 == 192 && b1 == 168 -> true // 192.168.0.0/16 RFC1918
            b0 == 169 && b1 == 254 -> true // 169.254.0.0/16 link-local
            b0 == 100 && b1 in 64..127 -> true // 100.64.0.0/10 CGNAT / Tailscale
            else -> false
        }
    }
}

class LanOnlyHttpInterceptor : Interceptor {
    override fun intercept(chain: Interceptor.Chain): Response {
        val req = chain.request()
        UrlValidator.validateUrlSecurity(req.url)
        return chain.proceed(req)
    }
}
