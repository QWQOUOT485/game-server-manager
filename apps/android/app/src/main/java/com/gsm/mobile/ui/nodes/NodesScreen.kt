package com.gsm.mobile.ui.nodes

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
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
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Computer
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.SystemUpdate
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.gsm.mobile.BuildConfig
import com.gsm.mobile.R
import com.gsm.mobile.core.crypto.HmacSigner
import com.gsm.mobile.core.crypto.UrlValidator
import com.gsm.mobile.data.EndpointMode
import com.gsm.mobile.data.PairingProbeOutcome
import com.gsm.mobile.data.SavedNode
import com.gsm.mobile.ui.theme.GsmColors
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.launch
import java.util.UUID

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NodesScreen(
    nodes: List<SavedNode>,
    activeNodeId: String?,
    canGoBack: Boolean,
    messages: SharedFlow<String>,
    onBack: () -> Unit,
    onSelectNode: (String) -> Unit,
    onDeleteNode: (String) -> Unit,
    onProbePairing: suspend (lanUrl: String, wanUrl: String, pairingKey: String) -> PairingProbeOutcome,
    onSaveNode: (SavedNode) -> Unit,
    onCheckUpdates: () -> Unit,
) {
    val snackbarHostState = remember { SnackbarHostState() }
    LaunchedEffect(messages) {
        messages.collect { msg ->
            snackbarHostState.showSnackbar(msg)
        }
    }

    var editingNode by remember { mutableStateOf<SavedNode?>(null) }
    var showAddDialog by remember { mutableStateOf(false) }
    var deleteTarget by remember { mutableStateOf<SavedNode?>(null) }

    Scaffold(
        containerColor = GsmColors.Background,
        snackbarHost = { SnackbarHost(snackbarHostState) },
        topBar = {
            TopAppBar(
                colors = TopAppBarDefaults.topAppBarColors(
                    containerColor = GsmColors.Surface,
                    titleContentColor = GsmColors.TextPrimary,
                ),
                navigationIcon = {
                    if (canGoBack) {
                        IconButton(onClick = onBack) {
                            Icon(
                                imageVector = Icons.AutoMirrored.Filled.ArrowBack,
                                contentDescription = stringResource(R.string.btn_back),
                            )
                        }
                    }
                },
                title = {
                    Column {
                        Text(
                            text = stringResource(R.string.nodes_title),
                            fontWeight = FontWeight.SemiBold,
                        )
                        Text(
                            text = stringResource(R.string.app_version_format, BuildConfig.VERSION_NAME),
                            style = MaterialTheme.typography.labelSmall,
                            color = GsmColors.TextMuted,
                        )
                    }
                },
                actions = {
                    TextButton(onClick = onCheckUpdates) {
                        Icon(
                            Icons.Default.SystemUpdate,
                            contentDescription = null,
                            modifier = Modifier.size(16.dp),
                        )
                        Spacer(Modifier.width(4.dp))
                        Text(stringResource(R.string.btn_check_updates))
                    }
                },
            )
        },
        floatingActionButton = {
            FloatingActionButton(
                onClick = {
                    editingNode = null
                    showAddDialog = true
                },
                containerColor = GsmColors.Primary,
                contentColor = GsmColors.OnPrimary,
            ) {
                Icon(Icons.Default.Add, contentDescription = stringResource(R.string.btn_add_node))
            }
        },
    ) { innerPadding ->
        if (nodes.isEmpty()) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(innerPadding)
                    .padding(24.dp),
                verticalArrangement = Arrangement.Center,
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Icon(
                    imageVector = Icons.Default.Computer,
                    contentDescription = null,
                    tint = GsmColors.Primary,
                    modifier = Modifier.size(56.dp),
                )
                Spacer(Modifier.height(16.dp))
                Text(
                    text = stringResource(R.string.nodes_empty_title),
                    style = MaterialTheme.typography.titleMedium,
                    fontWeight = FontWeight.SemiBold,
                )
                Spacer(Modifier.height(8.dp))
                Text(
                    text = stringResource(R.string.nodes_empty_sub),
                    style = MaterialTheme.typography.bodyMedium,
                    color = GsmColors.TextMuted,
                )
            }
        } else {
            LazyColumn(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(innerPadding)
                    .padding(horizontal = 16.dp, vertical = 12.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                items(nodes, key = { it.id }) { node ->
                    val isActive = node.id == activeNodeId
                    NodeCard(
                        node = node,
                        isActive = isActive,
                        onSelect = {
                            onSelectNode(node.id)
                            onBack()
                        },
                        onEdit = {
                            editingNode = node
                            showAddDialog = true
                        },
                        onDelete = { deleteTarget = node },
                    )
                }
            }
        }
    }

    if (showAddDialog) {
        AddEditNodeDialog(
            initial = editingNode,
            onDismiss = { showAddDialog = false },
            onProbePairing = onProbePairing,
            onConfirmSave = { saved ->
                onSaveNode(saved)
                showAddDialog = false
                if (canGoBack) onBack()
            },
        )
    }

    deleteTarget?.let { target ->
        AlertDialog(
            onDismissRequest = { deleteTarget = null },
            containerColor = GsmColors.Surface,
            title = { Text(stringResource(R.string.node_delete_title)) },
            text = { Text(stringResource(R.string.node_delete_msg, target.name)) },
            confirmButton = {
                Button(
                    colors = ButtonDefaults.buttonColors(containerColor = GsmColors.Offline),
                    onClick = {
                        onDeleteNode(target.id)
                        deleteTarget = null
                    },
                ) {
                    Text(stringResource(R.string.btn_delete))
                }
            },
            dismissButton = {
                TextButton(onClick = { deleteTarget = null }) {
                    Text(stringResource(R.string.btn_cancel))
                }
            },
        )
    }
}

@Composable
private fun NodeCard(
    node: SavedNode,
    isActive: Boolean,
    onSelect: () -> Unit,
    onEdit: () -> Unit,
    onDelete: () -> Unit,
) {
    Card(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onSelect),
        colors = CardDefaults.cardColors(containerColor = GsmColors.Surface),
        border = BorderStroke(
            width = if (isActive) 1.5.dp else 1.dp,
            color = if (isActive) GsmColors.Primary else GsmColors.Border,
        ),
    ) {
        Column(modifier = Modifier.padding(16.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.weight(1f),
                ) {
                    Icon(
                        imageVector = if (isActive) Icons.Default.CheckCircle else Icons.Default.Computer,
                        contentDescription = null,
                        tint = if (isActive) GsmColors.Primary else GsmColors.TextMuted,
                        modifier = Modifier.size(20.dp),
                    )
                    Spacer(Modifier.width(8.dp))
                    Text(
                        text = node.name,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (isActive) {
                        Surface(
                            color = GsmColors.Primary.copy(alpha = 0.16f),
                            shape = MaterialTheme.shapes.small,
                        ) {
                            Text(
                                text = stringResource(R.string.node_active_badge),
                                color = GsmColors.Primary,
                                style = MaterialTheme.typography.labelSmall,
                                modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                            )
                        }
                    }
                    IconButton(onClick = onEdit) {
                        Icon(
                            Icons.Default.Edit,
                            contentDescription = stringResource(R.string.btn_edit),
                            tint = GsmColors.TextMuted,
                        )
                    }
                    IconButton(onClick = onDelete) {
                        Icon(
                            Icons.Default.Delete,
                            contentDescription = stringResource(R.string.btn_delete),
                            tint = GsmColors.Offline,
                        )
                    }
                }
            }

            if (node.lanUrl.isNotBlank()) {
                Spacer(Modifier.height(4.dp))
                Text(
                    text = "${stringResource(R.string.node_lan_label)}: ${node.lanUrl}",
                    style = MaterialTheme.typography.bodySmall,
                    color = GsmColors.TextMuted,
                    fontFamily = FontFamily.Monospace,
                )
            }
            if (node.wanUrl.isNotBlank()) {
                Spacer(Modifier.height(2.dp))
                Text(
                    text = "${stringResource(R.string.node_wan_label)}: ${node.wanUrl}",
                    style = MaterialTheme.typography.bodySmall,
                    color = GsmColors.TextMuted,
                    fontFamily = FontFamily.Monospace,
                )
            }

            Spacer(Modifier.height(8.dp))
            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (!node.nodeFingerprint.isNullOrBlank()) {
                    Text(
                        text = stringResource(R.string.node_fp_short, node.nodeFingerprint),
                        style = MaterialTheme.typography.labelSmall,
                        color = GsmColors.TextMuted,
                        fontFamily = FontFamily.Monospace,
                    )
                }
                if (!node.tlsFingerprint.isNullOrBlank()) {
                    Surface(
                        color = GsmColors.Online.copy(alpha = 0.14f),
                        shape = MaterialTheme.shapes.small,
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(
                                Icons.Default.Lock,
                                contentDescription = null,
                                tint = GsmColors.Online,
                                modifier = Modifier.size(12.dp),
                            )
                            Spacer(Modifier.width(4.dp))
                            Text(
                                text = stringResource(R.string.node_tls_pinned),
                                color = GsmColors.Online,
                                style = MaterialTheme.typography.labelSmall,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun AddEditNodeDialog(
    initial: SavedNode?,
    onDismiss: () -> Unit,
    onProbePairing: suspend (lanUrl: String, wanUrl: String, pairingKey: String) -> PairingProbeOutcome,
    onConfirmSave: (SavedNode) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var name by remember { mutableStateOf(initial?.name.orEmpty()) }
    var lanUrl by remember { mutableStateOf(initial?.lanUrl.orEmpty()) }
    var wanUrl by remember { mutableStateOf(initial?.wanUrl.orEmpty()) }
    var pairingKey by remember { mutableStateOf(initial?.pairingKey.orEmpty()) }
    var isProbing by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var pendingTofu by remember { mutableStateOf<PairingProbeOutcome?>(null) }

    pendingTofu?.let { outcome ->
        val hostInfo = outcome.info.hostInfo
        val hostname = hostInfo?.hostname?.ifBlank { outcome.ping.hostname } ?: outcome.ping.hostname
        val role = hostInfo?.role ?: outcome.ping.role
        val nodeFp = hostInfo?.fingerprint ?: outcome.ping.fingerprint
        val tlsFp = outcome.certProbe?.sha256Fingerprint ?: hostInfo?.tlsFingerprint
        val savedWanCandidate = wanUrl.trim()
        val hasHttpsWan = savedWanCandidate.startsWith("https://", ignoreCase = true) ||
            (savedWanCandidate.isNotEmpty() && !savedWanCandidate.startsWith("http://", ignoreCase = true))
        val pinnedTlsFp = outcome.certProbe?.takeIf { !it.trustedBySystemCa }?.sha256Fingerprint
            ?: if (hasHttpsWan) {
                initial?.tlsFingerprint ?: hostInfo?.tlsFingerprint?.takeIf { it.isNotBlank() }
            } else {
                initial?.tlsFingerprint
            }

        AlertDialog(
            onDismissRequest = { pendingTofu = null },
            containerColor = GsmColors.Surface,
            title = { Text(stringResource(R.string.tofu_title)) },
            text = {
                Column(
                    modifier = Modifier.verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = stringResource(R.string.tofu_subtitle),
                        style = MaterialTheme.typography.bodySmall,
                        color = GsmColors.TextMuted,
                    )
                    TofuField(stringResource(R.string.tofu_hostname), hostname)
                    TofuField(stringResource(R.string.tofu_role), role.uppercase())
                    TofuField(
                        stringResource(R.string.tofu_endpoint),
                        "${if (outcome.endpoint.mode == EndpointMode.LAN) "LAN" else "WAN"} · ${outcome.endpoint.url}"
                    )
                    if (!nodeFp.isNullOrBlank()) {
                        TofuField(stringResource(R.string.tofu_node_fp), nodeFp, monospace = true)
                    }
                    TofuField(
                        stringResource(R.string.tofu_tls_fp),
                        tlsFp ?: stringResource(R.string.tofu_no_tls),
                        monospace = tlsFp != null,
                    )
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        val finalName = name.trim().ifBlank { hostname.ifBlank { "PC Node" } }
                        val savedLan = if (lanUrl.isNotBlank()) {
                            runCatching { UrlValidator.normalizeUserUrl(lanUrl, "http", 3456) }
                                .getOrElse { lanUrl.trim().trimEnd('/') }
                        } else {
                            ""
                        }
                        val savedWan = if (wanUrl.isNotBlank()) {
                            runCatching { UrlValidator.normalizeUserUrl(wanUrl, "https", 3456) }
                                .getOrElse { wanUrl.trim().trimEnd('/') }
                        } else {
                            ""
                        }
                        val saved = SavedNode(
                            id = initial?.id ?: UUID.randomUUID().toString(),
                            name = finalName,
                            lanUrl = savedLan,
                            wanUrl = savedWan,
                            pairingKey = HmacSigner.normalizePairingKey(pairingKey),
                            nodeFingerprint = nodeFp,
                            tlsFingerprint = pinnedTlsFp,
                            addedAt = initial?.addedAt ?: System.currentTimeMillis(),
                        )
                        pendingTofu = null
                        onConfirmSave(saved)
                    },
                ) {
                    Text(stringResource(R.string.btn_trust_save))
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingTofu = null }) {
                    Text(stringResource(R.string.btn_cancel))
                }
            },
        )
    }

    AlertDialog(
        onDismissRequest = { if (!isProbing) onDismiss() },
        containerColor = GsmColors.Surface,
        title = {
            Text(
                stringResource(
                    if (initial == null) R.string.dialog_add_node else R.string.dialog_edit_node
                )
            )
        },
        text = {
            Column(
                modifier = Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text(stringResource(R.string.field_node_name)) },
                    placeholder = { Text(stringResource(R.string.ph_node_name)) },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = lanUrl,
                    onValueChange = { lanUrl = it },
                    label = { Text(stringResource(R.string.field_lan_url)) },
                    placeholder = { Text(stringResource(R.string.ph_lan_url)) },
                    supportingText = {
                        val preview = if (lanUrl.isNotBlank()) {
                            runCatching { UrlValidator.normalizeUserUrl(lanUrl, "http", 3456) }.getOrNull()
                        } else {
                            null
                        }
                        Column {
                            Text(
                                text = stringResource(R.string.hint_lan_format),
                                color = GsmColors.TextMuted,
                            )
                            if (preview != null) {
                                Text(
                                    text = stringResource(R.string.hint_resolved_url, preview),
                                    color = GsmColors.Primary,
                                )
                            }
                        }
                    },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = wanUrl,
                    onValueChange = { wanUrl = it },
                    label = { Text(stringResource(R.string.field_wan_url)) },
                    placeholder = { Text(stringResource(R.string.ph_wan_url)) },
                    supportingText = {
                        val preview = if (wanUrl.isNotBlank()) {
                            runCatching { UrlValidator.normalizeUserUrl(wanUrl, "https", 3456) }.getOrNull()
                        } else {
                            null
                        }
                        Column {
                            Text(
                                text = stringResource(R.string.hint_wan_format),
                                color = GsmColors.TextMuted,
                            )
                            if (preview != null) {
                                Text(
                                    text = stringResource(R.string.hint_resolved_url, preview),
                                    color = GsmColors.Primary,
                                )
                            }
                        }
                    },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = pairingKey,
                    onValueChange = { pairingKey = it },
                    label = { Text(stringResource(R.string.field_pairing_key)) },
                    placeholder = { Text(stringResource(R.string.ph_pairing_key)) },
                    supportingText = {
                        Text(
                            text = stringResource(R.string.hint_key_format),
                            color = GsmColors.TextMuted,
                        )
                    },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                Text(
                    text = stringResource(R.string.pairing_hint),
                    style = MaterialTheme.typography.bodySmall,
                    color = GsmColors.TextMuted,
                )
                if (isProbing) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                        Text(
                            text = stringResource(R.string.probing_node),
                            style = MaterialTheme.typography.bodySmall,
                        )
                    }
                }
                if (!errorMsg.isNullOrBlank()) {
                    Text(
                        text = errorMsg.orEmpty(),
                        color = GsmColors.Offline,
                        style = MaterialTheme.typography.bodySmall,
                    )
                }
            }
        },
        confirmButton = {
            Button(
                enabled = !isProbing && (lanUrl.isNotBlank() || wanUrl.isNotBlank()) && pairingKey.isNotBlank(),
                onClick = {
                    isProbing = true
                    errorMsg = null
                    scope.launch {
                        runCatching {
                            val normLan = if (lanUrl.isNotBlank()) {
                                UrlValidator.normalizeUserUrl(lanUrl, "http", 3456)
                            } else {
                                ""
                            }
                            val normWan = if (wanUrl.isNotBlank()) {
                                UrlValidator.normalizeUserUrl(wanUrl, "https", 3456)
                            } else {
                                ""
                            }
                            onProbePairing(
                                normLan,
                                normWan,
                                HmacSigner.normalizePairingKey(pairingKey),
                            )
                        }.onSuccess { outcome ->
                            isProbing = false
                            pendingTofu = outcome
                        }.onFailure { err ->
                            isProbing = false
                            errorMsg = err.message ?: "Pairing failed"
                        }
                    }
                },
            ) {
                Text(stringResource(R.string.btn_test_pair))
            }
        },
        dismissButton = {
            OutlinedButton(
                enabled = !isProbing,
                onClick = onDismiss,
            ) {
                Text(stringResource(R.string.btn_cancel))
            }
        },
    )
}

@Composable
private fun TofuField(label: String, value: String, monospace: Boolean = false) {
    Column {
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = GsmColors.TextMuted,
        )
        Text(
            text = value,
            style = MaterialTheme.typography.bodySmall,
            fontFamily = if (monospace) FontFamily.Monospace else FontFamily.Default,
        )
    }
}
