package com.gsm.mobile.data

import com.gsm.mobile.core.crypto.CertificateProbeResult
import com.gsm.mobile.core.crypto.TlsPinMismatchException
import com.gsm.mobile.core.crypto.TlsPinning
import com.gsm.mobile.core.crypto.UrlValidator
import com.gsm.mobile.core.network.AgentInfoResponse
import com.gsm.mobile.core.network.AuthFailedException
import com.gsm.mobile.core.network.ConsoleEntryDto
import com.gsm.mobile.core.network.GsmApiClient
import com.gsm.mobile.core.network.GsmSseClient
import com.gsm.mobile.core.network.GsmSseEvent
import com.gsm.mobile.core.network.PingResponse
import com.gsm.mobile.core.network.ServerSnapshotDto
import kotlinx.coroutines.flow.Flow

enum class EndpointMode { LAN, WAN }

data class ActiveEndpoint(
    val url: String,
    val mode: EndpointMode,
)

data class PairingProbeOutcome(
    val endpoint: ActiveEndpoint,
    val ping: PingResponse,
    val info: AgentInfoResponse,
    val certProbe: CertificateProbeResult?,
)

class NodeFingerprintMismatchException(message: String) : Exception(message)

class NodeRepository(
    private val storage: NodeStorage,
    private val apiClient: GsmApiClient = GsmApiClient(),
    private val sseClient: GsmSseClient = GsmSseClient(),
) {
    val nodesFlow: Flow<List<SavedNode>> = storage.nodesFlow
    val activeNodeIdFlow: Flow<String?> = storage.activeNodeIdFlow

    suspend fun upsertNode(node: SavedNode) = storage.upsertNode(node)
    suspend fun deleteNode(nodeId: String) = storage.deleteNode(nodeId)
    suspend fun setActiveNode(nodeId: String) = storage.setActiveNode(nodeId)

    /**
     * Probes the candidate LAN or WAN URL during initial pairing:
     * 1. If HTTPS, captures the leaf certificate SHA-256 fingerprint for TOFU confirmation.
     * 2. Calls /ping and /info using HMAC-SHA256 to verify the pairing key and collect hostInfo.
     */
    suspend fun probeForPairing(
        lanUrl: String,
        wanUrl: String,
        pairingKey: String,
    ): PairingProbeOutcome {
        val candidates = buildList {
            if (lanUrl.isNotBlank()) {
                add(ActiveEndpoint(UrlValidator.normalizeUserUrl(lanUrl, "http", 3456), EndpointMode.LAN))
            }
            if (wanUrl.isNotBlank()) {
                add(ActiveEndpoint(UrlValidator.normalizeUserUrl(wanUrl, "https", 3456), EndpointMode.WAN))
            }
        }
        require(candidates.isNotEmpty()) { "At least one LAN or WAN URL is required" }

        var lastError: Throwable? = null
        for (candidate in candidates) {
            try {
                val certProbe = if (candidate.url.startsWith("https://", ignoreCase = true)) {
                    TlsPinning.probeCertificate(candidate.url)
                } else {
                    null
                }
                val timeout = if (candidate.mode == EndpointMode.LAN) 3_000L else 8_000L
                val tlsFp = certProbe?.sha256Fingerprint
                val ping = apiClient.ping(candidate.url, tlsFp, timeout)
                val info = apiClient.fetchAgentInfo(candidate.url, pairingKey, tlsFp, timeout)
                // If paired over HTTP LAN but a WAN HTTPS URL is also configured, try capturing its TLS cert pin.
                val resolvedCertProbe = certProbe ?: run {
                    val httpsWan = candidates.firstOrNull {
                        it.mode == EndpointMode.WAN && it.url.startsWith("https://", ignoreCase = true)
                    }
                    if (httpsWan != null) {
                        runCatching { TlsPinning.probeCertificate(httpsWan.url) }.getOrNull()
                    } else {
                        null
                    }
                }
                return PairingProbeOutcome(
                    endpoint = candidate,
                    ping = ping,
                    info = info,
                    certProbe = resolvedCertProbe,
                )
            } catch (e: AuthFailedException) {
                throw e
            } catch (e: Throwable) {
                lastError = e
            }
        }
        throw lastError ?: IllegalStateException("Unable to reach node")
    }

    suspend fun connectAndFetchInfo(node: SavedNode): Pair<ActiveEndpoint, AgentInfoResponse> {
        val candidates = buildList {
            if (node.lanUrl.isNotBlank()) {
                add(ActiveEndpoint(UrlValidator.normalizeUserUrl(node.lanUrl, "http", 3456), EndpointMode.LAN))
            }
            if (node.wanUrl.isNotBlank()) {
                add(ActiveEndpoint(UrlValidator.normalizeUserUrl(node.wanUrl, "https", 3456), EndpointMode.WAN))
            }
        }
        require(candidates.isNotEmpty()) { "Node has no configured URL" }

        var lastError: Throwable? = null
        for (candidate in candidates) {
            try {
                val timeout = if (candidate.mode == EndpointMode.LAN) 2_500L else 8_000L
                val info = apiClient.fetchAgentInfo(
                    baseUrl = candidate.url,
                    pairingKey = node.pairingKey,
                    tlsFingerprint = node.tlsFingerprint,
                    connectTimeoutMs = timeout,
                )
                val expectedNodeFp = node.nodeFingerprint?.trim()
                val actualNodeFp = info.hostInfo?.fingerprint?.trim()
                if (!expectedNodeFp.isNullOrEmpty() && !actualNodeFp.isNullOrEmpty() && expectedNodeFp != actualNodeFp) {
                    throw NodeFingerprintMismatchException(
                        "Node fingerprint changed: expected $expectedNodeFp, got $actualNodeFp"
                    )
                }
                return candidate to info
            } catch (e: AuthFailedException) {
                throw e
            } catch (e: TlsPinMismatchException) {
                throw e
            } catch (e: NodeFingerprintMismatchException) {
                throw e
            } catch (e: Throwable) {
                lastError = e
            }
        }
        throw lastError ?: IllegalStateException("All node endpoints unreachable")
    }

    fun observeEvents(endpointUrl: String, node: SavedNode): Flow<GsmSseEvent> {
        return sseClient.observeEvents(endpointUrl, node.pairingKey, node.tlsFingerprint)
    }

    suspend fun startServer(endpointUrl: String, node: SavedNode, profileId: String): ServerSnapshotDto? {
        return apiClient.startServer(endpointUrl, node.pairingKey, node.tlsFingerprint, profileId).snapshot
    }

    suspend fun stopServer(
        endpointUrl: String,
        node: SavedNode,
        profileId: String,
        countdownSec: Int = 10,
    ): ServerSnapshotDto? {
        return apiClient.stopServer(endpointUrl, node.pairingKey, node.tlsFingerprint, profileId, countdownSec).snapshot
    }

    suspend fun restartServer(
        endpointUrl: String,
        node: SavedNode,
        profileId: String,
        countdownSec: Int = 10,
    ): ServerSnapshotDto? {
        return apiClient.restartServer(endpointUrl, node.pairingKey, node.tlsFingerprint, profileId, countdownSec).snapshot
    }

    suspend fun saveWorld(endpointUrl: String, node: SavedNode, profileId: String) {
        apiClient.saveWorld(endpointUrl, node.pairingKey, node.tlsFingerprint, profileId)
    }

    suspend fun fetchConsoleHistory(
        endpointUrl: String,
        node: SavedNode,
        profileId: String,
        limit: Int = 200,
    ): List<ConsoleEntryDto> {
        return apiClient.fetchConsoleHistory(endpointUrl, node.pairingKey, node.tlsFingerprint, profileId, limit).entries
    }

    suspend fun sendCommand(endpointUrl: String, node: SavedNode, profileId: String, command: String) {
        apiClient.sendCommand(endpointUrl, node.pairingKey, node.tlsFingerprint, profileId, command)
    }
}
