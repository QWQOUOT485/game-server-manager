package com.gsm.mobile.core.crypto

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UrlValidatorTest {
    @Test
    fun `allows private LAN and Tailscale hosts over http`() {
        val lanHosts = listOf(
            "192.168.1.10",
            "10.0.0.5",
            "172.16.0.2",
            "172.31.255.254",
            "127.0.0.1",
            "localhost",
            "100.64.1.2",
            "gaming-pc.local",
        )
        lanHosts.forEach { host ->
            assertTrue("Expected LAN host: $host", UrlValidator.isPrivateLanHost(host))
            UrlValidator.validateUrlSecurity("http://$host:3456/api/v1/agent/info".toHttpUrl())
        }
    }

    @Test(expected = InsecureWanHttpException::class)
    fun `blocks public IPv4 cleartext http`() {
        assertFalse(UrlValidator.isPrivateLanHost("8.8.8.8"))
        UrlValidator.validateUrlSecurity("http://8.8.8.8:3456/api/v1/agent/info".toHttpUrl())
    }

    @Test(expected = InsecureWanHttpException::class)
    fun `blocks public DDNS domain cleartext http`() {
        assertFalse(UrlValidator.isPrivateLanHost("home.ddns.net"))
        UrlValidator.validateUrlSecurity("http://home.ddns.net:3456/api/v1/agent/info".toHttpUrl())
    }

    @Test
    fun `allows public WAN https`() {
        UrlValidator.validateUrlSecurity("https://home.ddns.net:3456/api/v1/agent/info".toHttpUrl())
        UrlValidator.validateUrlSecurity("https://8.8.8.8:3456/api/v1/agent/info".toHttpUrl())
    }
}
