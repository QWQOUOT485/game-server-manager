package com.gsm.mobile.ui

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.gsm.mobile.BuildConfig
import com.gsm.mobile.core.crypto.TlsPinMismatchException
import com.gsm.mobile.core.network.AgentHostInfoDto
import com.gsm.mobile.core.network.AuthFailedException
import com.gsm.mobile.core.network.ConsoleEntryDto
import com.gsm.mobile.core.network.GsmSseEvent
import com.gsm.mobile.core.network.RemoteNodeSummaryDto
import com.gsm.mobile.core.network.ServerProfileDto
import com.gsm.mobile.core.network.ServerSnapshotDto
import com.gsm.mobile.core.update.AppUpdateInfo
import com.gsm.mobile.core.update.AppUpdater
import com.gsm.mobile.data.ActiveEndpoint
import com.gsm.mobile.data.EndpointMode
import com.gsm.mobile.data.NodeFingerprintMismatchException
import com.gsm.mobile.data.NodeRepository
import com.gsm.mobile.data.NodeStorage
import com.gsm.mobile.data.PairingProbeOutcome
import com.gsm.mobile.data.SavedNode
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

enum class ConnectionStatus {
    IDLE,
    CONNECTING,
    ONLINE_LAN,
    ONLINE_WAN,
    OFFLINE,
    AUTH_FAILED,
    TLS_MISMATCH,
}

data class UpdateUiState(
    val checking: Boolean = false,
    val downloading: Boolean = false,
    val downloadProgress: Float = 0f,
    val updateInfo: AppUpdateInfo? = null,
    val showDialog: Boolean = false,
    val dismissedVersion: String? = null,
    val error: String? = null,
)

data class MainUiState(
    val nodes: List<SavedNode> = emptyList(),
    val activeNodeId: String? = null,
    val activeEndpoint: ActiveEndpoint? = null,
    val connectionStatus: ConnectionStatus = ConnectionStatus.IDLE,
    val hostInfo: AgentHostInfoDto? = null,
    val profiles: List<ServerProfileDto> = emptyList(),
    val snapshots: Map<String, ServerSnapshotDto> = emptyMap(),
    val remoteNodes: List<RemoteNodeSummaryDto> = emptyList(),
    val consoleLogs: Map<String, List<ConsoleEntryDto>> = emptyMap(),
    val commandHistory: List<String> = emptyList(),
    val isRefreshing: Boolean = false,
    val busyServerIds: Set<String> = emptySet(),
    val lastError: String? = null,
    val update: UpdateUiState = UpdateUiState(),
) {
    val activeNode: SavedNode?
        get() = nodes.firstOrNull { it.id == activeNodeId }
}

class MainViewModel(application: Application) : AndroidViewModel(application) {
    private val repository = NodeRepository(NodeStorage(application.applicationContext))
    private val appUpdater = AppUpdater()

    private val _uiState = MutableStateFlow(MainUiState())
    val uiState: StateFlow<MainUiState> = _uiState.asStateFlow()

    private val _messages = MutableSharedFlow<String>(extraBufferCapacity = 8)
    val messages: SharedFlow<String> = _messages.asSharedFlow()

    private var sseJob: Job? = null
    private var isForeground = false
    private var connectionGen = 0L

    init {
        checkForUpdates(manual = false)
        viewModelScope.launch {
            combine(repository.nodesFlow, repository.activeNodeIdFlow) { nodes, activeId ->
                nodes to (activeId ?: nodes.firstOrNull()?.id)
            }.collect { (nodes, resolvedActiveId) ->
                val prevNode = _uiState.value.activeNode
                val nextNode = nodes.firstOrNull { it.id == resolvedActiveId }
                _uiState.update {
                    it.copy(
                        nodes = nodes,
                        activeNodeId = resolvedActiveId,
                    )
                }
                if (nextNode == null) {
                    stopSse()
                    _uiState.update {
                        it.copy(
                            activeEndpoint = null,
                            connectionStatus = ConnectionStatus.IDLE,
                            hostInfo = null,
                            profiles = emptyList(),
                            snapshots = emptyMap(),
                            lastError = null,
                        )
                    }
                } else if (prevNode?.id != nextNode.id ||
                    prevNode.lanUrl != nextNode.lanUrl ||
                    prevNode.wanUrl != nextNode.wanUrl ||
                    prevNode.pairingKey != nextNode.pairingKey ||
                    prevNode.tlsFingerprint != nextNode.tlsFingerprint
                ) {
                    if (prevNode?.id != nextNode.id) {
                        stopSse()
                        _uiState.update {
                            it.copy(
                                activeEndpoint = null,
                                connectionStatus = ConnectionStatus.IDLE,
                                hostInfo = null,
                                profiles = emptyList(),
                                snapshots = emptyMap(),
                                remoteNodes = emptyList(),
                                consoleLogs = emptyMap(),
                                lastError = null,
                            )
                        }
                    }
                    if (isForeground) {
                        connectActiveNode()
                    }
                }
            }
        }
    }

    fun onForegroundStarted() {
        isForeground = true
        if (_uiState.value.activeNode != null) {
            connectActiveNode()
        }
    }

    fun onForegroundStopped() {
        isForeground = false
        stopSse()
    }

    fun selectNode(nodeId: String) {
        viewModelScope.launch {
            repository.setActiveNode(nodeId)
        }
    }

    fun deleteNode(nodeId: String) {
        viewModelScope.launch {
            repository.deleteNode(nodeId)
        }
    }

    suspend fun probeForPairing(
        lanUrl: String,
        wanUrl: String,
        pairingKey: String,
    ): PairingProbeOutcome {
        return repository.probeForPairing(lanUrl, wanUrl, pairingKey)
    }

    fun saveNode(node: SavedNode) {
        viewModelScope.launch {
            repository.upsertNode(node)
            repository.setActiveNode(node.id)
        }
    }

    fun refreshActiveNode() {
        connectActiveNode()
    }

    private fun stopSse() {
        connectionGen += 1
        sseJob?.cancel()
        sseJob = null
    }

    private fun connectActiveNode() {
        val node = _uiState.value.activeNode ?: return
        stopSse()
        val myGen = connectionGen
        sseJob = viewModelScope.launch {
            _uiState.update {
                it.copy(
                    connectionStatus = ConnectionStatus.CONNECTING,
                    isRefreshing = true,
                    lastError = null,
                )
            }
            try {
                val (endpoint, info) = repository.connectAndFetchInfo(node)
                if (myGen != connectionGen) return@launch
                val status = if (endpoint.mode == EndpointMode.LAN) {
                    ConnectionStatus.ONLINE_LAN
                } else {
                    ConnectionStatus.ONLINE_WAN
                }
                _uiState.update {
                    it.copy(
                        activeEndpoint = endpoint,
                        connectionStatus = status,
                        hostInfo = info.hostInfo,
                        profiles = info.profiles,
                        snapshots = info.snapshots.associateBy { s -> s.profileId },
                        remoteNodes = info.remoteNodes,
                        isRefreshing = false,
                        lastError = null,
                    )
                }

                var consecutiveDisconnects = 0
                repository.observeEvents(endpoint.url, node).collect { evt ->
                    if (myGen != connectionGen) return@collect
                    when (evt) {
                        is GsmSseEvent.Connected -> {
                            consecutiveDisconnects = 0
                            _uiState.update { st ->
                                st.copy(
                                    connectionStatus = if (endpoint.mode == EndpointMode.LAN) {
                                        ConnectionStatus.ONLINE_LAN
                                    } else {
                                        ConnectionStatus.ONLINE_WAN
                                    },
                                    lastError = null,
                                )
                            }
                        }
                        is GsmSseEvent.Init -> {
                            consecutiveDisconnects = 0
                            _uiState.update { st ->
                                st.copy(
                                    hostInfo = evt.payload.hostInfo ?: st.hostInfo,
                                    profiles = evt.payload.profiles,
                                    snapshots = evt.payload.snapshots.associateBy { it.profileId },
                                    remoteNodes = evt.payload.remoteNodes,
                                )
                            }
                        }
                        is GsmSseEvent.Snapshot -> {
                            _uiState.update { st ->
                                st.copy(snapshots = st.snapshots + (evt.snapshot.profileId to evt.snapshot))
                            }
                        }
                        is GsmSseEvent.StateChanged -> {
                            val snap = evt.payload.snapshot
                            if (snap != null) {
                                _uiState.update { st ->
                                    st.copy(snapshots = st.snapshots + (snap.profileId to snap))
                                }
                            }
                        }
                        is GsmSseEvent.Profiles -> {
                            _uiState.update { st ->
                                st.copy(
                                    profiles = evt.payload.profiles,
                                    snapshots = evt.payload.snapshots.associateBy { it.profileId },
                                    remoteNodes = evt.payload.remoteNodes,
                                )
                            }
                        }
                        is GsmSseEvent.Console -> {
                            val entry = evt.entry
                            _uiState.update { st ->
                                val prev = st.consoleLogs[entry.profileId].orEmpty()
                                val updated = (prev + entry).takeLast(MAX_CONSOLE_LINES)
                                st.copy(consoleLogs = st.consoleLogs + (entry.profileId to updated))
                            }
                        }
                        is GsmSseEvent.Heartbeat -> {
                            _uiState.update { st ->
                                st.copy(hostInfo = evt.payload.hostInfo ?: st.hostInfo)
                            }
                        }
                        is GsmSseEvent.Crash -> {
                            val srvName = evt.payload.profileName.ifBlank {
                                _uiState.value.profiles.firstOrNull { it.id == evt.payload.profileId }?.name
                                    ?: evt.payload.profileId
                            }
                            val detail = buildString {
                                if (!evt.payload.reason.isNullOrBlank()) {
                                    append(evt.payload.reason)
                                } else if (evt.payload.exitCode != null) {
                                    append("exit=${evt.payload.exitCode}")
                                }
                                if (!evt.payload.signal.isNullOrBlank()) {
                                    if (isNotEmpty()) append(", ")
                                    append("signal=${evt.payload.signal}")
                                }
                            }
                            val msg = if (detail.isNotEmpty()) "$srvName ($detail)" else srvName
                            _messages.tryEmit("Crash: $msg")
                        }
                        is GsmSseEvent.AuthFailed -> {
                            _uiState.update { st ->
                                st.copy(
                                    connectionStatus = ConnectionStatus.AUTH_FAILED,
                                    lastError = evt.message,
                                )
                            }
                        }
                        is GsmSseEvent.TlsMismatch -> {
                            _uiState.update { st ->
                                st.copy(
                                    connectionStatus = ConnectionStatus.TLS_MISMATCH,
                                    lastError = evt.message,
                                )
                            }
                        }
                        is GsmSseEvent.Disconnected -> {
                            consecutiveDisconnects += 1
                            _uiState.update { st ->
                                st.copy(
                                    connectionStatus = ConnectionStatus.OFFLINE,
                                    lastError = evt.reason,
                                )
                            }
                            if (consecutiveDisconnects >= 2 && isForeground) {
                                connectActiveNode()
                                return@collect
                            }
                        }
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: AuthFailedException) {
                if (myGen != connectionGen) return@launch
                _uiState.update {
                    it.copy(
                        connectionStatus = ConnectionStatus.AUTH_FAILED,
                        isRefreshing = false,
                        lastError = e.message,
                    )
                }
            } catch (e: TlsPinMismatchException) {
                if (myGen != connectionGen) return@launch
                _uiState.update {
                    it.copy(
                        connectionStatus = ConnectionStatus.TLS_MISMATCH,
                        isRefreshing = false,
                        lastError = e.message,
                    )
                }
            } catch (e: NodeFingerprintMismatchException) {
                if (myGen != connectionGen) return@launch
                _uiState.update {
                    it.copy(
                        connectionStatus = ConnectionStatus.TLS_MISMATCH,
                        isRefreshing = false,
                        lastError = e.message,
                    )
                }
            } catch (e: Exception) {
                if (myGen != connectionGen) return@launch
                _uiState.update {
                    it.copy(
                        connectionStatus = ConnectionStatus.OFFLINE,
                        isRefreshing = false,
                        lastError = e.message,
                    )
                }
            }
        }
    }

    fun startServer(profileId: String, toastMessage: String) = runServerAction(profileId, toastMessage) { url, node ->
        val snap = repository.startServer(url, node, profileId)
        if (snap != null) {
            _uiState.update { it.copy(snapshots = it.snapshots + (snap.profileId to snap)) }
        }
    }

    fun stopServer(profileId: String, toastMessage: String) = runServerAction(profileId, toastMessage) { url, node ->
        val snap = repository.stopServer(url, node, profileId)
        if (snap != null) {
            _uiState.update { it.copy(snapshots = it.snapshots + (snap.profileId to snap)) }
        }
    }

    fun restartServer(profileId: String, toastMessage: String) = runServerAction(profileId, toastMessage) { url, node ->
        val snap = repository.restartServer(url, node, profileId)
        if (snap != null) {
            _uiState.update { it.copy(snapshots = it.snapshots + (snap.profileId to snap)) }
        }
    }

    fun saveWorld(profileId: String, toastMessage: String) = runServerAction(profileId, toastMessage) { url, node ->
        repository.saveWorld(url, node, profileId)
    }

    fun loadConsoleHistory(profileId: String) {
        val node = _uiState.value.activeNode ?: return
        val url = _uiState.value.activeEndpoint?.url ?: return
        viewModelScope.launch {
            runCatching {
                repository.fetchConsoleHistory(url, node, profileId, limit = 200)
            }.onSuccess { entries ->
                _uiState.update { st ->
                    st.copy(consoleLogs = st.consoleLogs + (profileId to entries.takeLast(MAX_CONSOLE_LINES)))
                }
            }.onFailure { err ->
                _messages.tryEmit(err.message ?: "Failed to load console history")
            }
        }
    }

    fun clearLocalConsole(profileId: String) {
        _uiState.update { st ->
            st.copy(consoleLogs = st.consoleLogs + (profileId to emptyList()))
        }
    }

    fun sendCommand(profileId: String, command: String, toastMessage: String? = null) {
        val trimmed = command.trim()
        if (trimmed.isEmpty()) return
        val node = _uiState.value.activeNode ?: return
        val url = _uiState.value.activeEndpoint?.url ?: return
        viewModelScope.launch {
            runCatching {
                repository.sendCommand(url, node, profileId, trimmed)
            }.onSuccess {
                _uiState.update { st ->
                    val nextHistory = (st.commandHistory.filterNot { it == trimmed } + trimmed).takeLast(40)
                    st.copy(commandHistory = nextHistory)
                }
                if (!toastMessage.isNullOrBlank()) _messages.tryEmit(toastMessage)
            }.onFailure { err ->
                _messages.tryEmit(err.message ?: "Command failed")
            }
        }
    }

    private fun runServerAction(
        profileId: String,
        toastMessage: String,
        block: suspend (String, SavedNode) -> Unit,
    ) {
        val node = _uiState.value.activeNode ?: return
        val url = _uiState.value.activeEndpoint?.url ?: return
        viewModelScope.launch {
            _uiState.update { it.copy(busyServerIds = it.busyServerIds + profileId) }
            try {
                block(url, node)
                _messages.tryEmit(toastMessage)
            } catch (e: Exception) {
                _messages.tryEmit(e.message ?: "Action failed")
            } finally {
                _uiState.update { it.copy(busyServerIds = it.busyServerIds - profileId) }
            }
        }
    }

    fun checkForUpdates(
        manual: Boolean,
        latestToast: String? = null,
        failedPrefix: String? = null,
    ) {
        if (_uiState.value.update.checking) return
        viewModelScope.launch {
            _uiState.update { it.copy(update = it.update.copy(checking = true, error = null)) }
            runCatching {
                appUpdater.checkForUpdate(BuildConfig.VERSION_NAME)
            }.onSuccess { info ->
                _uiState.update { st ->
                    st.copy(
                        update = st.update.copy(
                            checking = false,
                            updateInfo = info,
                            showDialog = if (manual && info.hasUpdate) true else st.update.showDialog,
                            dismissedVersion = if (manual) null else st.update.dismissedVersion,
                        )
                    )
                }
                if (manual && !info.hasUpdate && !latestToast.isNullOrBlank()) {
                    _messages.tryEmit(latestToast.format(info.currentVersion))
                }
            }.onFailure { err ->
                val msg = err.message ?: "Error"
                _uiState.update { it.copy(update = it.update.copy(checking = false, error = msg)) }
                if (manual && !failedPrefix.isNullOrBlank()) {
                    _messages.tryEmit(failedPrefix.format(msg))
                }
            }
        }
    }

    fun openUpdateDialog() {
        _uiState.update { it.copy(update = it.update.copy(showDialog = true, error = null)) }
    }

    fun dismissUpdateDialog() {
        _uiState.update { it.copy(update = it.update.copy(showDialog = false)) }
    }

    fun dismissUpdateBanner() {
        val ver = _uiState.value.update.updateInfo?.latestVersion
        _uiState.update { it.copy(update = it.update.copy(dismissedVersion = ver)) }
    }

    fun downloadAndInstallUpdate(permissionNeededMsg: String) {
        val appContext = getApplication<Application>()
        val info = _uiState.value.update.updateInfo ?: return
        if (!AppUpdater.canInstallPackages(appContext)) {
            _uiState.update { it.copy(update = it.update.copy(error = permissionNeededMsg)) }
            runCatching {
                appContext.startActivity(AppUpdater.createUnknownSourcesIntent(appContext))
            }.onFailure { err ->
                _uiState.update { it.copy(update = it.update.copy(error = err.message ?: permissionNeededMsg)) }
            }
            return
        }
        if (_uiState.value.update.downloading) return
        viewModelScope.launch {
            _uiState.update {
                it.copy(update = it.update.copy(downloading = true, downloadProgress = 0f, error = null))
            }
            var lastPct = -1
            var lastEmitMs = 0L
            runCatching {
                appUpdater.downloadAndVerifyApk(appContext.cacheDir, info) { downloaded, total ->
                    val frac = if (total > 0L) (downloaded.toFloat() / total.toFloat()).coerceIn(0f, 1f) else 0f
                    val pct = (frac * 100f).toInt()
                    val nowMs = System.currentTimeMillis()
                    if (pct != lastPct || nowMs - lastEmitMs >= 100L) {
                        lastPct = pct
                        lastEmitMs = nowMs
                        _uiState.update { it.copy(update = it.update.copy(downloadProgress = frac)) }
                    }
                }
            }.onSuccess { apkFile ->
                _uiState.update {
                    it.copy(update = it.update.copy(downloading = false, downloadProgress = 1f, showDialog = false))
                }
                runCatching {
                    appContext.startActivity(AppUpdater.createInstallIntent(appContext, apkFile))
                }.onFailure { err ->
                    _messages.tryEmit(err.message ?: "Unable to launch installer")
                }
            }.onFailure { err ->
                _uiState.update {
                    it.copy(
                        update = it.update.copy(
                            downloading = false,
                            error = err.message ?: "Download failed",
                        )
                    )
                }
            }
        }
    }

    companion object {
        private const val MAX_CONSOLE_LINES = 1500
    }
}
