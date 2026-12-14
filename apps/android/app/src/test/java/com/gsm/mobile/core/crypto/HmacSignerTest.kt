package com.gsm.mobile.core.crypto

import org.junit.Assert.assertEquals
import org.junit.Test

class HmacSignerTest {
    @Test
    fun `matches AgentServer signAgentRequest vector for agent info`() {
        val sig = HmacSigner.sign(
            pairingKey = "ABCD-1234-EFGH-5678",
            method = "GET",
            pathWithQuery = "/api/v1/agent/info",
            timestampMs = "1734160000000",
            nonce = "nonce-abc-123",
        )
        assertEquals("706440801e12c318c5e47e84733cadfe9a97af24d33337ba1c2534bae937997d", sig)
    }

    @Test
    fun `matches AgentServer signAgentRequest vector with query string`() {
        val sig = HmacSigner.sign(
            pairingKey = "ABCD-1234-EFGH-5678",
            method = "get",
            pathWithQuery = "/api/v1/servers/mc-1/console?limit=200",
            timestampMs = "1734160000999",
            nonce = "nonce-xyz-999",
        )
        assertEquals("8510b2e8a5d20d5bf8e9ef4a0cc047f2f49d5d7931e6424610f106fb3832c04d", sig)
    }

    @Test
    fun `normalizes lowercase and mixed-case pairing keys identically`() {
        val expected = "706440801e12c318c5e47e84733cadfe9a97af24d33337ba1c2534bae937997d"
        val lowerSig = HmacSigner.sign(
            pairingKey = "abcd-1234-efgh-5678",
            method = "GET",
            pathWithQuery = "/api/v1/agent/info",
            timestampMs = "1734160000000",
            nonce = "nonce-abc-123",
        )
        val mixedSig = HmacSigner.sign(
            pairingKey = "  AbCd-1234-efGH-5678  ",
            method = "GET",
            pathWithQuery = "/api/v1/agent/info",
            timestampMs = "1734160000000",
            nonce = "nonce-abc-123",
        )
        assertEquals(expected, lowerSig)
        assertEquals(expected, mixedSig)
    }
}
