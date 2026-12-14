package com.gsm.mobile.core.network

import com.gsm.mobile.core.crypto.HmacSigner
import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

class GsmApiClientTest {
    private lateinit var server: MockWebServer
    private lateinit var client: GsmApiClient
    private val pairingKey = "ABCD-1234-EFGH-5678"

    @Before
    fun setUp() {
        server = MockWebServer()
        server.start()
        client = GsmApiClient()
    }

    @After
    fun tearDown() {
        server.shutdown()
    }

    private fun baseUrl(): String = "http://127.0.0.1:${server.port}"

    @Test
    fun `ping parses agent metadata without auth headers`() = runTest {
        server.enqueue(
            MockResponse().setBody(
                """{"ok":true,"protocol":"gsm-agent-v1","hostname":"GAMING-PC","role":"agent","appVersion":"0.6.4","pairingRequired":true,"fingerprint":"ABC-123","tlsEnabled":false,"serverCount":1,"onlineServerCount":1}"""
            )
        )
        val res = client.ping(baseUrl(), tlsFingerprint = null)
        assertTrue(res.ok)
        assertEquals("gsm-agent-v1", res.protocol)
        assertEquals("GAMING-PC", res.hostname)

        val recorded = server.takeRequest()
        assertEquals("/api/v1/agent/ping", recorded.path)
        assertNull(recorded.getHeader("Authorization"))
        assertNull(recorded.getHeader("X-GSM-Auth-Sig"))
    }

    @Test
    fun `fetchAgentInfo sends valid HMAC headers and decodes local and hub remote profiles`() = runTest {
        server.enqueue(
            MockResponse().setBody(
                """{"ok":true,"hostInfo":{"hostname":"GAMING-PC","role":"master","appVersion":"0.6.6","fingerprint":"ABC-123"},"profiles":[{"id":"mc-1","name":"Cobblemon","adapter":"minecraft","isRemote":false,"quickCommands":[{"id":"q1","label":"Players","command":"list"}]},{"id":"node::msi::agent-mc","name":"MSI SMP","adapter":"minecraft","isRemote":true,"nodeId":"msi","nodeName":"MSI-PC","nodeHost":"192.168.0.147"}],"snapshots":[{"profileId":"mc-1","name":"Cobblemon","adapter":"minecraft","state":"online","playerCount":3,"maxPlayers":20,"latencyMs":12,"version":"Fabric 1.21.1"}],"remoteNodes":[{"id":"msi","name":"MSI-PC","host":"192.168.0.147","port":3456,"state":"online","serverCount":1,"onlineServerCount":0}]}"""
            )
        )

        val info = client.fetchAgentInfo(baseUrl(), pairingKey, tlsFingerprint = null)
        assertTrue(info.ok)
        assertEquals(2, info.profiles.size)
        assertEquals("mc-1", info.profiles.first().id)
        assertTrue(info.profiles[1].isRemote)
        assertEquals("MSI-PC", info.profiles[1].nodeName)
        assertEquals(1, info.remoteNodes.size)
        assertEquals("online", info.snapshots.first().state)
        assertEquals(3, info.snapshots.first().playerCount)

        val recorded = server.takeRequest()
        assertEquals("/api/v1/agent/info?scope=hub", recorded.path)
        assertNull(recorded.getHeader("Authorization"))
        val ts = recorded.getHeader("X-GSM-Auth-Ts")!!
        val nonce = recorded.getHeader("X-GSM-Auth-Nonce")!!
        val sig = recorded.getHeader("X-GSM-Auth-Sig")!!
        assertEquals(HmacSigner.sign(pairingKey, "GET", "/api/v1/agent/info?scope=hub", ts, nonce), sig)
    }

    @Test
    fun `power actions, console history, and sendCommand work with HMAC`() = runTest {
        server.enqueue(MockResponse().setBody("""{"ok":true,"snapshot":{"profileId":"mc-1","state":"starting"}}"""))
        server.enqueue(MockResponse().setBody("""{"ok":true,"snapshot":{"profileId":"mc-1","state":"closing"}}"""))
        server.enqueue(MockResponse().setBody("""{"ok":true,"snapshot":{"profileId":"mc-1","state":"closing"}}"""))
        server.enqueue(MockResponse().setBody("""{"ok":true}"""))
        server.enqueue(
            MockResponse().setBody(
                """{"ok":true,"entries":[{"profileId":"mc-1","timestamp":"2026-12-14T00:00:00Z","level":"info","line":"Server started"}]}"""
            )
        )
        server.enqueue(MockResponse().setBody("""{"ok":true}"""))

        assertEquals("starting", client.startServer(baseUrl(), pairingKey, null, "mc-1").snapshot?.state)
        assertEquals("closing", client.stopServer(baseUrl(), pairingKey, null, "mc-1").snapshot?.state)
        assertEquals("closing", client.restartServer(baseUrl(), pairingKey, null, "mc-1").snapshot?.state)
        assertTrue(client.saveWorld(baseUrl(), pairingKey, null, "mc-1").ok)

        val history = client.fetchConsoleHistory(baseUrl(), pairingKey, null, "mc-1", limit = 200)
        assertEquals(1, history.entries.size)
        assertEquals("Server started", history.entries.first().line)

        assertTrue(client.sendCommand(baseUrl(), pairingKey, null, "mc-1", "list").ok)

        // Verify the console history request signed the query string too
        repeat(4) { server.takeRequest() }
        val consoleReq = server.takeRequest()
        assertEquals("/api/v1/servers/mc-1/console?limit=200", consoleReq.path)
        val ts = consoleReq.getHeader("X-GSM-Auth-Ts")!!
        val nonce = consoleReq.getHeader("X-GSM-Auth-Nonce")!!
        val sig = consoleReq.getHeader("X-GSM-Auth-Sig")!!
        assertEquals(
            HmacSigner.sign(pairingKey, "GET", "/api/v1/servers/mc-1/console?limit=200", ts, nonce),
            sig
        )
    }

    @Test(expected = AuthFailedException::class)
    fun `throws AuthFailedException on 401`() = runTest {
        server.enqueue(MockResponse().setResponseCode(401).setBody("""{"ok":false,"error":"Bad signature"}"""))
        client.fetchAgentInfo(baseUrl(), "WRONG-KEY", tlsFingerprint = null)
    }
}
