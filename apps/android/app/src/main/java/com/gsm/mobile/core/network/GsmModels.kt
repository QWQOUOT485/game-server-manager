package com.gsm.mobile.core.network

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

val GsmJson = Json {
    ignoreUnknownKeys = true
    isLenient = true
    coerceInputValues = true
}

@Serializable
data class PingResponse(
    val ok: Boolean = false,
    val protocol: String = "",
    val hostname: String = "",
    val role: String = "agent",
    val appVersion: String = "",
    val pairingRequired: Boolean = true,
    val fingerprint: String? = null,
    val securityLock: Boolean = false,
    val tlsEnabled: Boolean = false,
    val tlsFingerprint: String? = null,
    val serverCount: Int = 0,
    val onlineServerCount: Int = 0,
    val error: String? = null,
)

@Serializable
data class AgentHostInfoDto(
    val hostname: String = "",
    val platform: String = "",
    val arch: String = "",
    val role: String = "agent",
    val appVersion: String = "",
    val uptimeSec: Long = 0,
    val cpuCount: Int = 1,
    val memoryTotalMB: Int = 0,
    val memoryUsedMB: Int = 0,
    val memoryPercent: Double = 0.0,
    val diskFreeGB: Double? = null,
    val diskTotalGB: Double? = null,
    val fingerprint: String? = null,
    val securityLock: Boolean = false,
    val tlsEnabled: Boolean = false,
    val tlsFingerprint: String? = null,
)

@Serializable
data class QuickCommandDto(
    val id: String = "",
    val label: String = "",
    val command: String = "",
    val category: String? = null,
    val confirm: Boolean = false,
    val fillOnly: Boolean = false,
)

@Serializable
data class ServerProfileDto(
    val id: String = "",
    val name: String = "",
    val adapter: String = "generic",
    val enabled: Boolean = true,
    val publicVisible: Boolean = true,
    val quickCommands: List<QuickCommandDto> = emptyList(),
    val isRemote: Boolean = false,
    val nodeId: String? = null,
    val nodeName: String? = null,
    val nodeHost: String? = null,
)

@Serializable
data class RemoteNodeSummaryDto(
    val id: String = "",
    val name: String = "",
    val host: String = "",
    val port: Int = 3456,
    val state: String = "offline",
    val serverCount: Int = 0,
    val onlineServerCount: Int = 0,
)

@Serializable
data class PlayerInfoDto(
    val name: String = "",
    val id: String? = null,
    val level: Int? = null,
)

@Serializable
data class ServerMetricsDto(
    val cpuPercent: Double? = null,
    val memoryMB: Double? = null,
    val uptimeSec: Long? = null,
)

@Serializable
data class ClosingInfoDto(
    val until: String = "",
    val message: String = "",
    val isRestart: Boolean = false,
)

@Serializable
data class ServerSnapshotDto(
    val profileId: String = "",
    val name: String = "",
    val adapter: String = "generic",
    val state: String = "offline",
    val managedByApp: Boolean = false,
    val pid: Int? = null,
    val version: String? = null,
    val motd: String? = null,
    val players: List<PlayerInfoDto> = emptyList(),
    val playerCount: Int = 0,
    val maxPlayers: Int? = null,
    val latencyMs: Int? = null,
    val probeError: String? = null,
    val port: Int? = null,
    val metrics: ServerMetricsDto? = null,
    val closing: ClosingInfoDto? = null,
    val backingUp: Boolean = false,
    val checkedAt: String = "",
)

@Serializable
data class AgentInfoResponse(
    val ok: Boolean = false,
    val hostInfo: AgentHostInfoDto? = null,
    val profiles: List<ServerProfileDto> = emptyList(),
    val snapshots: List<ServerSnapshotDto> = emptyList(),
    val remoteNodes: List<RemoteNodeSummaryDto> = emptyList(),
    val error: String? = null,
)

@Serializable
data class ConsoleEntryDto(
    val profileId: String = "",
    val timestamp: String = "",
    val level: String = "info",
    val line: String = "",
)

@Serializable
data class ConsoleHistoryResponse(
    val ok: Boolean = false,
    val entries: List<ConsoleEntryDto> = emptyList(),
    val error: String? = null,
)

@Serializable
data class ActionSnapshotResponse(
    val ok: Boolean = false,
    val snapshot: ServerSnapshotDto? = null,
    val error: String? = null,
)

@Serializable
data class SimpleOkResponse(
    val ok: Boolean = false,
    val error: String? = null,
)

@Serializable
data class StopRequestBody(
    val countdownSec: Int = 10,
    val message: String? = null,
)

@Serializable
data class CommandRequestBody(
    val command: String? = null,
    val lines: List<String>? = null,
)

@Serializable
data class SseInitPayload(
    val hostInfo: AgentHostInfoDto? = null,
    val profiles: List<ServerProfileDto> = emptyList(),
    val snapshots: List<ServerSnapshotDto> = emptyList(),
    val remoteNodes: List<RemoteNodeSummaryDto> = emptyList(),
)

@Serializable
data class SseProfilesPayload(
    val profiles: List<ServerProfileDto> = emptyList(),
    val snapshots: List<ServerSnapshotDto> = emptyList(),
    val remoteNodes: List<RemoteNodeSummaryDto> = emptyList(),
)

@Serializable
data class SseStateChangedPayload(
    val profileId: String = "",
    val previousState: String = "",
    val currentState: String = "",
    val snapshot: ServerSnapshotDto? = null,
)

@Serializable
data class SseCrashPayload(
    val profileId: String = "",
    val profileName: String = "",
    val exitCode: Int? = null,
    val signal: String? = null,
    val reason: String? = null,
)

@Serializable
data class SseHeartbeatPayload(
    val ts: Long = 0,
    val hostInfo: AgentHostInfoDto? = null,
)
