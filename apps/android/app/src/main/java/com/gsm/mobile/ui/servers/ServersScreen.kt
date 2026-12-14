package com.gsm.mobile.ui.servers

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Computer
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.RestartAlt
import androidx.compose.material.icons.filled.Save
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.SystemUpdate
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.gsm.mobile.R
import com.gsm.mobile.core.network.ServerProfileDto
import com.gsm.mobile.core.network.ServerSnapshotDto
import com.gsm.mobile.ui.ConnectionStatus
import com.gsm.mobile.ui.MainUiState
import com.gsm.mobile.ui.theme.GsmColors
import kotlinx.coroutines.flow.SharedFlow

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ServersScreen(
    uiState: MainUiState,
    messages: SharedFlow<String>,
    onOpenNodes: () -> Unit,
    onRefresh: () -> Unit,
    onCheckUpdates: (latestToast: String, failedFmt: String) -> Unit,
    onOpenUpdateDialog: () -> Unit,
    onDismissUpdateBanner: () -> Unit,
    onStartServer: (profileId: String, toast: String) -> Unit,
    onStopServer: (profileId: String, toast: String) -> Unit,
    onRestartServer: (profileId: String, toast: String) -> Unit,
    onSaveWorld: (profileId: String, toast: String) -> Unit,
    onOpenConsole: (profileId: String) -> Unit,
) {
    val snackbarHostState = remember { SnackbarHostState() }
    var confirmStopTarget by remember { mutableStateOf<ServerProfileDto?>(null) }
    var confirmRestartTarget by remember { mutableStateOf<ServerProfileDto?>(null) }

    LaunchedEffect(messages) {
        messages.collect { msg ->
            snackbarHostState.showSnackbar(msg)
        }
    }

    val startToast = stringResource(R.string.toast_start_sent)
    val stopToast = stringResource(R.string.toast_stop_sent)
    val restartToast = stringResource(R.string.toast_restart_sent)
    val saveToast = stringResource(R.string.toast_save_sent)
    val latestToastFmt = stringResource(R.string.update_latest_toast)
    val checkFailedFmt = stringResource(R.string.update_check_failed)

    Scaffold(
        containerColor = GsmColors.Background,
        snackbarHost = { SnackbarHost(snackbarHostState) },
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = GsmColors.Surface,
                    titleContentColor = GsmColors.TextPrimary,
                ),
                title = {
                    Column {
                        Text(
                            text = uiState.activeNode?.name ?: stringResource(R.string.servers_title),
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (uiState.activeNode != null) {
                            ConnectionStatusRow(
                                status = uiState.connectionStatus,
                                isTls = !uiState.activeNode?.tlsFingerprint.isNullOrBlank(),
                                hubPcCount = if (uiState.remoteNodes.isNotEmpty()) uiState.remoteNodes.size + 1 else 0,
                            )
                        }
                    }
                },
                actions = {
                    if (uiState.update.checking) {
                        CircularProgressIndicator(
                            modifier = Modifier
                                .padding(end = 8.dp)
                                .size(18.dp),
                            strokeWidth = 2.dp,
                        )
                    } else {
                        IconButton(onClick = { onCheckUpdates(latestToastFmt, checkFailedFmt) }) {
                            Icon(
                                Icons.Default.SystemUpdate,
                                contentDescription = stringResource(R.string.btn_check_updates),
                                tint = if (uiState.update.updateInfo?.hasUpdate == true) {
                                    GsmColors.Primary
                                } else {
                                    GsmColors.TextMuted
                                },
                            )
                        }
                    }
                    if (uiState.isRefreshing) {
                        CircularProgressIndicator(
                            modifier = Modifier
                                .padding(end = 8.dp)
                                .size(20.dp),
                            strokeWidth = 2.dp,
                        )
                    } else if (uiState.activeNode != null) {
                        IconButton(onClick = onRefresh) {
                            Icon(
                                Icons.Default.Refresh,
                                contentDescription = stringResource(R.string.btn_refresh),
                            )
                        }
                    }
                    IconButton(onClick = onOpenNodes) {
                        Icon(
                            Icons.Default.Computer,
                            contentDescription = stringResource(R.string.nav_nodes),
                        )
                    }
                },
            )
        },
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding),
        ) {
            val updInfo = uiState.update.updateInfo
            if (updInfo != null && updInfo.hasUpdate && uiState.update.dismissedVersion != updInfo.latestVersion) {
                Surface(
                    color = GsmColors.Primary.copy(alpha = 0.14f),
                    border = BorderStroke(1.dp, GsmColors.Primary.copy(alpha = 0.45f)),
                    shape = MaterialTheme.shapes.medium,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 8.dp)
                        .clickable { onOpenUpdateDialog() },
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(
                            Icons.Default.SystemUpdate,
                            contentDescription = null,
                            tint = GsmColors.Primary,
                            modifier = Modifier.size(20.dp),
                        )
                        Spacer(Modifier.width(10.dp))
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = stringResource(R.string.update_banner_title, updInfo.latestVersion),
                                style = MaterialTheme.typography.labelLarge,
                                color = GsmColors.TextPrimary,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Text(
                                text = stringResource(R.string.update_banner_sub),
                                style = MaterialTheme.typography.bodySmall,
                                color = GsmColors.TextMuted,
                            )
                        }
                        IconButton(onClick = onDismissUpdateBanner) {
                            Icon(
                                Icons.Default.Close,
                                contentDescription = stringResource(R.string.btn_close),
                                tint = GsmColors.TextMuted,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }
                }
            }

            if (uiState.connectionStatus == ConnectionStatus.AUTH_FAILED ||
                uiState.connectionStatus == ConnectionStatus.TLS_MISMATCH
            ) {
                Surface(
                    color = GsmColors.Offline.copy(alpha = 0.15f),
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 8.dp),
                    shape = MaterialTheme.shapes.medium,
                ) {
                    Column(modifier = Modifier.padding(12.dp)) {
                        Text(
                            text = stringResource(R.string.auth_failed_banner),
                            color = GsmColors.Error,
                            style = MaterialTheme.typography.bodySmall,
                        )
                        if (!uiState.lastError.isNullOrBlank()) {
                            Spacer(Modifier.height(4.dp))
                            Text(
                                text = uiState.lastError,
                                color = GsmColors.TextMuted,
                                style = MaterialTheme.typography.labelSmall,
                            )
                        }
                    }
                }
            }

            if (uiState.activeNode == null) {
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(24.dp),
                    verticalArrangement = Arrangement.Center,
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Text(
                        text = stringResource(R.string.no_active_node),
                        style = MaterialTheme.typography.titleMedium,
                    )
                    Spacer(Modifier.height(12.dp))
                    Button(onClick = onOpenNodes) {
                        Text(stringResource(R.string.go_to_nodes))
                    }
                }
            } else if (uiState.profiles.isEmpty() && !uiState.isRefreshing) {
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(24.dp),
                    verticalArrangement = Arrangement.Center,
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Text(
                        text = stringResource(R.string.servers_empty),
                        color = GsmColors.TextMuted,
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
            } else {
                val hasRemote = uiState.profiles.any { it.isRemote } || uiState.remoteNodes.isNotEmpty()
                val localProfiles = remember(uiState.profiles) { uiState.profiles.filter { !it.isRemote } }
                val remoteGroups = remember(uiState.profiles) {
                    uiState.profiles
                        .filter { it.isRemote }
                        .groupBy { it.nodeId ?: it.nodeName ?: "remote" }
                }

                LazyColumn(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(horizontal = 16.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    if (hasRemote) {
                        item(key = "header-local") {
                            HostGroupHeader(
                                title = uiState.hostInfo?.hostname?.ifBlank {
                                    stringResource(R.string.hub_local_pc_header)
                                } ?: stringResource(R.string.hub_local_pc_header),
                                subtitle = stringResource(R.string.hub_local_pc_header),
                                isOnline = uiState.connectionStatus == ConnectionStatus.ONLINE_LAN ||
                                    uiState.connectionStatus == ConnectionStatus.ONLINE_WAN,
                            )
                        }
                    }
                    items(localProfiles, key = { it.id }) { profile ->
                        val snapshot = uiState.snapshots[profile.id]
                        val isBusy = profile.id in uiState.busyServerIds
                        ServerCard(
                            profile = profile,
                            snapshot = snapshot,
                            isBusy = isBusy,
                            onStart = { onStartServer(profile.id, startToast) },
                            onSave = { onSaveWorld(profile.id, saveToast) },
                            onRestart = { confirmRestartTarget = profile },
                            onStop = { confirmStopTarget = profile },
                            onOpenConsole = { onOpenConsole(profile.id) },
                        )
                    }

                    remoteGroups.forEach { (nodeKey, groupProfiles) ->
                        val first = groupProfiles.firstOrNull()
                        val nodeSummary = uiState.remoteNodes.firstOrNull { it.id == nodeKey }
                        val nodeName = first?.nodeName ?: nodeSummary?.name ?: nodeKey
                        val nodeHost = first?.nodeHost ?: nodeSummary?.host.orEmpty()
                        item(key = "header-remote-$nodeKey") {
                            HostGroupHeader(
                                title = nodeName,
                                subtitle = if (nodeHost.isNotBlank()) {
                                    stringResource(R.string.hub_remote_pc_header, nodeName, nodeHost)
                                } else {
                                    nodeName
                                },
                                isOnline = nodeSummary?.state == "online",
                            )
                        }
                        items(groupProfiles, key = { it.id }) { profile ->
                            val snapshot = uiState.snapshots[profile.id]
                            val isBusy = profile.id in uiState.busyServerIds
                            ServerCard(
                                profile = profile,
                                snapshot = snapshot,
                                isBusy = isBusy,
                                onStart = { onStartServer(profile.id, startToast) },
                                onSave = { onSaveWorld(profile.id, saveToast) },
                                onRestart = { confirmRestartTarget = profile },
                                onStop = { confirmStopTarget = profile },
                                onOpenConsole = { onOpenConsole(profile.id) },
                            )
                        }
                    }

                    // Show offline or 0-server remote nodes from uiState.remoteNodes so Hub PC count matches the list
                    uiState.remoteNodes
                        .filter { it.id !in remoteGroups.keys }
                        .forEach { nodeSummary ->
                            val nodeKey = nodeSummary.id
                            val nodeName = nodeSummary.name.ifBlank { nodeKey }
                            val isOnline = nodeSummary.state == "online"
                            item(key = "header-remote-empty-$nodeKey") {
                                HostGroupHeader(
                                    title = nodeName,
                                    subtitle = if (nodeSummary.host.isNotBlank()) {
                                        stringResource(R.string.hub_remote_pc_header, nodeName, nodeSummary.host)
                                    } else {
                                        nodeName
                                    },
                                    isOnline = isOnline,
                                )
                            }
                            item(key = "empty-remote-card-$nodeKey") {
                                Card(
                                    modifier = Modifier.fillMaxWidth(),
                                    colors = CardDefaults.cardColors(containerColor = GsmColors.Surface),
                                    border = BorderStroke(1.dp, GsmColors.Border),
                                ) {
                                    Text(
                                        text = stringResource(
                                            if (isOnline) R.string.hub_remote_no_servers else R.string.hub_remote_offline
                                        ),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = if (isOnline) GsmColors.TextMuted else GsmColors.Offline,
                                        modifier = Modifier.padding(14.dp),
                                    )
                                }
                            }
                        }
                }
            }
        }
    }

    confirmStopTarget?.let { target ->
        AlertDialog(
            onDismissRequest = { confirmStopTarget = null },
            containerColor = GsmColors.Surface,
            title = { Text(stringResource(R.string.confirm_stop_title)) },
            text = { Text(stringResource(R.string.confirm_stop_msg, target.name)) },
            confirmButton = {
                Button(
                    colors = ButtonDefaults.buttonColors(containerColor = GsmColors.Offline),
                    onClick = {
                        onStopServer(target.id, stopToast)
                        confirmStopTarget = null
                    },
                ) {
                    Text(stringResource(R.string.action_stop))
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmStopTarget = null }) {
                    Text(stringResource(R.string.btn_cancel))
                }
            },
        )
    }

    confirmRestartTarget?.let { target ->
        AlertDialog(
            onDismissRequest = { confirmRestartTarget = null },
            containerColor = GsmColors.Surface,
            title = { Text(stringResource(R.string.confirm_restart_title)) },
            text = { Text(stringResource(R.string.confirm_restart_msg, target.name)) },
            confirmButton = {
                Button(
                    colors = ButtonDefaults.buttonColors(containerColor = GsmColors.Starting),
                    onClick = {
                        onRestartServer(target.id, restartToast)
                        confirmRestartTarget = null
                    },
                ) {
                    Text(stringResource(R.string.action_restart))
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmRestartTarget = null }) {
                    Text(stringResource(R.string.btn_cancel))
                }
            },
        )
    }
}

@Composable
fun AppUpdateDialog(
    updateState: com.gsm.mobile.ui.UpdateUiState,
    onDismiss: () -> Unit,
    onDownloadInstall: (permissionMsg: String) -> Unit,
) {
    val context = LocalContext.current
    val permNeededMsg = stringResource(R.string.update_permission_needed)
    val updInfo = updateState.updateInfo
    if (!updateState.showDialog || updInfo == null) return

    val openReleasePage = {
        val rawUrl = updInfo.releaseUrl.trim()
        if (rawUrl.startsWith("https://", ignoreCase = true) ||
            rawUrl.startsWith("http://", ignoreCase = true)
        ) {
            runCatching {
                context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(rawUrl)))
            }
        }
    }

    AlertDialog(
        onDismissRequest = { if (!updateState.downloading) onDismiss() },
        containerColor = GsmColors.Surface,
        title = { Text(stringResource(R.string.update_dialog_title, updInfo.latestVersion)) },
        text = {
            Column(
                modifier = Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(
                    text = stringResource(
                        R.string.update_current_latest,
                        updInfo.currentVersion,
                        updInfo.latestVersion,
                    ),
                    style = MaterialTheme.typography.labelLarge,
                    color = GsmColors.Primary,
                )
                Text(
                    text = updInfo.releaseNotes.ifBlank { stringResource(R.string.update_notes_empty) },
                    style = MaterialTheme.typography.bodySmall,
                    color = GsmColors.TextPrimary,
                )
                if (updateState.downloading) {
                    val pct = (updateState.downloadProgress * 100f).toInt().coerceIn(0, 100)
                    LinearProgressIndicator(
                        progress = { updateState.downloadProgress },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Text(
                        text = stringResource(R.string.update_downloading, pct),
                        style = MaterialTheme.typography.labelSmall,
                        color = GsmColors.TextMuted,
                    )
                }
                if (!updateState.error.isNullOrBlank()) {
                    Text(
                        text = updateState.error,
                        style = MaterialTheme.typography.bodySmall,
                        color = GsmColors.Offline,
                    )
                }
            }
        },
        confirmButton = {
            if (!updInfo.apkDownloadUrl.isNullOrBlank()) {
                Button(
                    enabled = !updateState.downloading,
                    onClick = { onDownloadInstall(permNeededMsg) },
                ) {
                    Text(stringResource(R.string.update_download_install))
                }
            } else {
                Button(onClick = openReleasePage) {
                    Text(stringResource(R.string.update_open_github))
                }
            }
        },
        dismissButton = {
            Row {
                TextButton(
                    enabled = !updateState.downloading,
                    onClick = openReleasePage,
                ) {
                    Text(stringResource(R.string.update_open_github))
                }
                TextButton(
                    enabled = !updateState.downloading,
                    onClick = onDismiss,
                ) {
                    Text(stringResource(R.string.btn_close))
                }
            }
        },
    )
}

@Composable
private fun HostGroupHeader(title: String, subtitle: String, isOnline: Boolean) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(top = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(
                Icons.Default.Computer,
                contentDescription = null,
                tint = if (isOnline) GsmColors.Primary else GsmColors.TextMuted,
                modifier = Modifier.size(16.dp),
            )
            Spacer(Modifier.width(6.dp))
            Text(
                text = title,
                style = MaterialTheme.typography.labelLarge,
                color = GsmColors.TextPrimary,
                fontWeight = FontWeight.SemiBold,
            )
        }
        if (subtitle != title) {
            Text(
                text = subtitle,
                style = MaterialTheme.typography.labelSmall,
                color = GsmColors.TextMuted,
            )
        }
    }
}

@Composable
private fun ConnectionStatusRow(status: ConnectionStatus, isTls: Boolean, hubPcCount: Int = 0) {
    val (labelRes, color) = when (status) {
        ConnectionStatus.IDLE -> R.string.conn_offline to GsmColors.TextMuted
        ConnectionStatus.CONNECTING -> R.string.conn_connecting to GsmColors.Starting
        ConnectionStatus.ONLINE_LAN -> R.string.conn_online_lan to GsmColors.Online
        ConnectionStatus.ONLINE_WAN -> R.string.conn_online_wan to GsmColors.Primary
        ConnectionStatus.OFFLINE -> R.string.conn_offline to GsmColors.Offline
        ConnectionStatus.AUTH_FAILED -> R.string.conn_auth_failed to GsmColors.Offline
        ConnectionStatus.TLS_MISMATCH -> R.string.conn_tls_mismatch to GsmColors.Offline
    }
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(
            text = stringResource(labelRes),
            style = MaterialTheme.typography.labelSmall,
            color = color,
        )
        if (isTls) {
            Spacer(Modifier.width(6.dp))
            Icon(
                Icons.Default.Lock,
                contentDescription = null,
                tint = GsmColors.Online,
                modifier = Modifier.size(12.dp),
            )
            Spacer(Modifier.width(2.dp))
            Text(
                text = "HTTPS",
                style = MaterialTheme.typography.labelSmall,
                color = GsmColors.Online,
            )
        }
        if (hubPcCount > 1) {
            Spacer(Modifier.width(6.dp))
            Text(
                text = "· ${stringResource(R.string.hub_pill_format, hubPcCount)}",
                style = MaterialTheme.typography.labelSmall,
                color = GsmColors.Primary,
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ServerCard(
    profile: ServerProfileDto,
    snapshot: ServerSnapshotDto?,
    isBusy: Boolean,
    onStart: () -> Unit,
    onSave: () -> Unit,
    onRestart: () -> Unit,
    onStop: () -> Unit,
    onOpenConsole: () -> Unit,
) {
    val state = snapshot?.state ?: "offline"
    val (stateRes, badgeColor) = when (state) {
        "online" -> R.string.state_online to GsmColors.Online
        "starting" -> R.string.state_starting to GsmColors.Starting
        "closing" -> R.string.state_closing to GsmColors.Closing
        else -> R.string.state_offline to GsmColors.Offline
    }

    Card(
        modifier = Modifier.fillMaxWidth(),
        colors = CardDefaults.cardColors(containerColor = GsmColors.Surface),
        border = BorderStroke(1.dp, GsmColors.Border),
    ) {
        Column(modifier = Modifier.padding(16.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = profile.name,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    val versionLabel = snapshot?.version?.takeIf { it.isNotBlank() }
                        ?: profile.adapter.uppercase()
                    val portPart = snapshot?.port?.let { " · ${stringResource(R.string.port_format, it)}" }.orEmpty()
                    Text(
                        text = "$versionLabel$portPart",
                        style = MaterialTheme.typography.bodySmall,
                        color = GsmColors.TextMuted,
                    )
                }
                Surface(
                    color = badgeColor.copy(alpha = 0.16f),
                    shape = MaterialTheme.shapes.small,
                ) {
                    Text(
                        text = stringResource(stateRes),
                        color = badgeColor,
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp),
                    )
                }
            }

            Spacer(Modifier.height(10.dp))
            Row(
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                val maxPlayersStr = snapshot?.maxPlayers?.toString()
                    ?: stringResource(R.string.players_unknown_max)
                Text(
                    text = stringResource(R.string.players_format, snapshot?.playerCount ?: 0, maxPlayersStr),
                    style = MaterialTheme.typography.bodySmall,
                    color = GsmColors.TextPrimary,
                )
                snapshot?.latencyMs?.let { ms ->
                    Text(
                        text = stringResource(R.string.latency_format, ms),
                        style = MaterialTheme.typography.bodySmall,
                        color = GsmColors.Primary,
                    )
                }
            }

            val cpu = snapshot?.metrics?.cpuPercent
            val mem = snapshot?.metrics?.memoryMB
            if (cpu != null && mem != null) {
                Spacer(Modifier.height(4.dp))
                Text(
                    text = stringResource(R.string.metrics_format, cpu, mem),
                    style = MaterialTheme.typography.labelSmall,
                    color = GsmColors.TextMuted,
                )
            }

            Spacer(Modifier.height(12.dp))
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Button(
                    enabled = !isBusy && state == "offline",
                    onClick = onStart,
                    colors = ButtonDefaults.buttonColors(
                        containerColor = GsmColors.Online,
                        contentColor = Color(0xFF04140A),
                    ),
                ) {
                    Icon(Icons.Default.PlayArrow, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text(stringResource(R.string.action_start))
                }

                OutlinedButton(
                    enabled = !isBusy && state != "offline",
                    onClick = onSave,
                ) {
                    Icon(Icons.Default.Save, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text(stringResource(R.string.action_save))
                }

                OutlinedButton(
                    enabled = !isBusy && state != "offline" && state != "closing",
                    onClick = onRestart,
                ) {
                    Icon(Icons.Default.RestartAlt, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text(stringResource(R.string.action_restart))
                }

                Button(
                    enabled = !isBusy && state != "offline" && state != "closing",
                    onClick = onStop,
                    colors = ButtonDefaults.buttonColors(
                        containerColor = GsmColors.Offline,
                        contentColor = Color.White,
                    ),
                ) {
                    Icon(Icons.Default.Stop, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text(stringResource(R.string.action_stop))
                }

                OutlinedButton(onClick = onOpenConsole) {
                    Icon(Icons.Default.Terminal, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text(stringResource(R.string.action_console))
                }
            }
        }
    }
}
