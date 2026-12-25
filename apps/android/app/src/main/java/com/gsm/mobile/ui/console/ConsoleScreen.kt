package com.gsm.mobile.ui.console

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.ArrowDownward
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.DeleteSweep
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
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
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.gsm.mobile.R
import com.gsm.mobile.core.network.ConsoleEntryDto
import com.gsm.mobile.core.network.QuickCommandDto
import com.gsm.mobile.core.network.ServerProfileDto
import com.gsm.mobile.core.network.ServerSnapshotDto
import com.gsm.mobile.ui.theme.GsmColors
import kotlinx.coroutines.flow.SharedFlow

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ConsoleScreen(
    profile: ServerProfileDto?,
    snapshot: ServerSnapshotDto?,
    logs: List<ConsoleEntryDto>,
    commandHistory: List<String>,
    activeEndpointUrl: String? = null,
    messages: SharedFlow<String>,
    onBack: () -> Unit,
    onLoadHistory: () -> Unit,
    onClearLogs: () -> Unit,
    onSendCommand: (String, String?) -> Unit,
) {
    val snackbarHostState = remember { SnackbarHostState() }
    LaunchedEffect(messages) {
        messages.collect { msg ->
            snackbarHostState.showSnackbar(msg)
        }
    }
    val lifecycleOwner = LocalLifecycleOwner.current
    var hasLoadedInitial by remember(profile?.id, activeEndpointUrl) { mutableStateOf(false) }
    LaunchedEffect(profile?.id, activeEndpointUrl) {
        if (!activeEndpointUrl.isNullOrBlank()) {
            hasLoadedInitial = true
            onLoadHistory()
        }
    }
    DisposableEffect(lifecycleOwner, profile?.id, activeEndpointUrl) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_START) {
                if (hasLoadedInitial && !activeEndpointUrl.isNullOrBlank()) {
                    onLoadHistory()
                }
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    var autoScroll by remember { mutableStateOf(true) }
    var showSearch by remember { mutableStateOf(false) }
    var searchQuery by remember { mutableStateOf("") }
    var commandText by remember { mutableStateOf("") }
    var historyCursor by remember { mutableIntStateOf(-1) }
    var confirmQuickCmd by remember { mutableStateOf<QuickCommandDto?>(null) }

    val filteredLogs = remember(logs, searchQuery) {
        val q = searchQuery.trim()
        if (q.isEmpty()) logs else logs.filter { it.line.contains(q, ignoreCase = true) }
    }
    val listState = rememberLazyListState()

    LaunchedEffect(filteredLogs.size, autoScroll) {
        if (autoScroll && filteredLogs.isNotEmpty()) {
            listState.scrollToItem(filteredLogs.lastIndex)
        }
    }

    val cmdSentToast = stringResource(R.string.toast_cmd_sent)
    val defaultQuickListLabel = stringResource(R.string.quick_cmd_list)
    val defaultQuickSaveLabel = stringResource(R.string.quick_cmd_save)
    val quickChips = remember(profile?.quickCommands, defaultQuickListLabel, defaultQuickSaveLabel) {
        val custom = profile?.quickCommands.orEmpty()
        if (custom.isNotEmpty()) {
            custom
        } else {
            listOf(
                QuickCommandDto(id = "list", label = defaultQuickListLabel, command = "list"),
                QuickCommandDto(id = "save", label = defaultQuickSaveLabel, command = "save-all"),
            )
        }
    }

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
                    IconButton(onClick = onBack) {
                        Icon(
                            Icons.AutoMirrored.Filled.ArrowBack,
                            contentDescription = stringResource(R.string.btn_back),
                        )
                    }
                },
                title = {
                    Column {
                        Text(
                            text = profile?.name ?: stringResource(R.string.console_title),
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        val st = snapshot?.state ?: "offline"
                        Text(
                            text = "${stringResource(R.string.console_title)} · ${st.uppercase()}",
                            style = MaterialTheme.typography.labelSmall,
                            color = GsmColors.TextMuted,
                        )
                    }
                },
                actions = {
                    IconButton(onClick = { autoScroll = !autoScroll }) {
                        Icon(
                            imageVector = if (autoScroll) Icons.Default.Pause else Icons.Default.PlayArrow,
                            contentDescription = stringResource(
                                if (autoScroll) R.string.console_autoscroll_on else R.string.console_autoscroll_off
                            ),
                            tint = if (autoScroll) GsmColors.Primary else GsmColors.TextMuted,
                        )
                    }
                    IconButton(onClick = { showSearch = !showSearch }) {
                        Icon(
                            Icons.Default.Search,
                            contentDescription = stringResource(R.string.console_filter_hint),
                            tint = if (showSearch) GsmColors.Primary else GsmColors.TextMuted,
                        )
                    }
                    IconButton(onClick = onClearLogs) {
                        Icon(
                            Icons.Default.DeleteSweep,
                            contentDescription = null,
                            tint = GsmColors.TextMuted,
                        )
                    }
                },
            )
        },
    ) { innerPadding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
                .imePadding(),
        ) {
            if (showSearch) {
                OutlinedTextField(
                    value = searchQuery,
                    onValueChange = { searchQuery = it },
                    placeholder = { Text(stringResource(R.string.console_filter_hint)) },
                    singleLine = true,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                )
            }

            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .background(GsmColors.Background)
                    .padding(horizontal = 12.dp, vertical = 8.dp),
            ) {
                if (filteredLogs.isEmpty()) {
                    Text(
                        text = stringResource(R.string.console_empty),
                        color = GsmColors.TextMuted,
                        style = MaterialTheme.typography.bodySmall,
                        modifier = Modifier.align(Alignment.Center),
                    )
                } else {
                    LazyColumn(
                        state = listState,
                        verticalArrangement = Arrangement.spacedBy(3.dp),
                        modifier = Modifier.fillMaxSize(),
                    ) {
                        items(filteredLogs) { entry ->
                            val lineColor = when (entry.level.lowercase()) {
                                "error" -> GsmColors.Error
                                "warn" -> GsmColors.Warn
                                "system" -> GsmColors.Primary
                                else -> GsmColors.TextPrimary
                            }
                            Text(
                                text = entry.line,
                                color = lineColor,
                                fontFamily = FontFamily.Monospace,
                                fontSize = 12.sp,
                                lineHeight = 16.sp,
                            )
                        }
                    }
                }
            }

            // Quick commands bar
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 12.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                quickChips.forEach { qc ->
                    AssistChip(
                        onClick = {
                            val hasPlaceholder = Regex("\\{([^{}:\\r\\n]+)\\}").containsMatchIn(qc.command)
                            if (qc.fillOnly || hasPlaceholder) {
                                commandText = qc.command
                            } else if (qc.confirm) {
                                confirmQuickCmd = qc
                            } else {
                                onSendCommand(qc.command, cmdSentToast)
                            }
                        },
                        label = {
                            Text(
                                text = qc.label.ifBlank { qc.command },
                                style = MaterialTheme.typography.labelSmall,
                            )
                        },
                    )
                }
            }

            // Sticky command input bar
            Surface(
                color = GsmColors.Surface,
                tonalElevation = 2.dp,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 8.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (commandHistory.isNotEmpty()) {
                        IconButton(
                            onClick = {
                                val nextIdx = if (historyCursor < 0) {
                                    commandHistory.lastIndex
                                } else {
                                    (historyCursor - 1).coerceAtLeast(0)
                                }
                                historyCursor = nextIdx
                                commandText = commandHistory[nextIdx]
                            },
                            modifier = Modifier.size(36.dp),
                        ) {
                            Icon(
                                Icons.Default.ArrowUpward,
                                contentDescription = stringResource(R.string.console_history_prev),
                                tint = GsmColors.TextMuted,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                        IconButton(
                            onClick = {
                                if (historyCursor >= 0) {
                                    if (historyCursor >= commandHistory.lastIndex) {
                                        historyCursor = -1
                                        commandText = ""
                                    } else {
                                        historyCursor += 1
                                        commandText = commandHistory[historyCursor]
                                    }
                                }
                            },
                            modifier = Modifier.size(36.dp),
                        ) {
                            Icon(
                                Icons.Default.ArrowDownward,
                                contentDescription = stringResource(R.string.console_history_next),
                                tint = GsmColors.TextMuted,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }

                    OutlinedTextField(
                        value = commandText,
                        onValueChange = { commandText = it },
                        placeholder = { Text(stringResource(R.string.console_input_hint)) },
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                        keyboardActions = KeyboardActions(
                            onSend = {
                                val cmd = commandText.trim()
                                if (cmd.isNotEmpty()) {
                                    onSendCommand(cmd, cmdSentToast)
                                    commandText = ""
                                    historyCursor = -1
                                }
                            }
                        ),
                        modifier = Modifier.weight(1f),
                    )
                    Spacer(Modifier.width(6.dp))
                    IconButton(
                        enabled = commandText.isNotBlank(),
                        onClick = {
                            val cmd = commandText.trim()
                            if (cmd.isNotEmpty()) {
                                onSendCommand(cmd, cmdSentToast)
                                commandText = ""
                                historyCursor = -1
                            }
                        },
                    ) {
                        Icon(
                            Icons.AutoMirrored.Filled.Send,
                            contentDescription = stringResource(R.string.console_send),
                            tint = if (commandText.isNotBlank()) GsmColors.Primary else GsmColors.TextMuted,
                        )
                    }
                }
            }
        }
    }

    confirmQuickCmd?.let { qc ->
        AlertDialog(
            onDismissRequest = { confirmQuickCmd = null },
            containerColor = GsmColors.Surface,
            title = { Text(stringResource(R.string.quick_cmd_confirm_title)) },
            text = { Text(stringResource(R.string.quick_cmd_confirm_msg, qc.command)) },
            confirmButton = {
                Button(
                    onClick = {
                        onSendCommand(qc.command, cmdSentToast)
                        confirmQuickCmd = null
                    },
                ) {
                    Text(stringResource(R.string.btn_confirm))
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmQuickCmd = null }) {
                    Text(stringResource(R.string.btn_cancel))
                }
            },
        )
    }
}
