package com.gsm.mobile

import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.Lifecycle
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import androidx.navigation.navArgument
import com.gsm.mobile.ui.MainViewModel
import com.gsm.mobile.ui.console.ConsoleScreen
import com.gsm.mobile.ui.nodes.NodesScreen
import com.gsm.mobile.ui.servers.ServersScreen
import com.gsm.mobile.ui.theme.GsmMobileTheme

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            GsmMobileTheme {
                val vm: MainViewModel = viewModel()
                val uiState by vm.uiState.collectAsStateWithLifecycle()
                val navController = rememberNavController()
                val lifecycleOwner = LocalLifecycleOwner.current

                DisposableEffect(lifecycleOwner) {
                    val observer = LifecycleEventObserver { _, event ->
                        when (event) {
                            Lifecycle.Event.ON_START -> vm.onForegroundStarted()
                            Lifecycle.Event.ON_STOP -> vm.onForegroundStopped()
                            else -> Unit
                        }
                    }
                    lifecycleOwner.lifecycle.addObserver(observer)
                    onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
                }

                val context = LocalContext.current
                val latestToastFmt = stringResource(R.string.update_latest_toast)
                val checkFailedFmt = stringResource(R.string.update_check_failed)

                NavHost(
                    navController = navController,
                    startDestination = "servers",
                ) {
                    composable("servers") {
                        ServersScreen(
                            uiState = uiState,
                            messages = vm.messages,
                            onOpenNodes = { navController.navigate("nodes") },
                            onRefresh = { vm.refreshActiveNode() },
                            onCheckUpdates = { latestFmt, failFmt ->
                                vm.checkForUpdates(manual = true, latestToast = latestFmt, failedPrefix = failFmt)
                            },
                            onOpenUpdateDialog = { vm.openUpdateDialog() },
                            onDismissUpdateDialog = { vm.dismissUpdateDialog() },
                            onDismissUpdateBanner = { vm.dismissUpdateBanner() },
                            onDownloadInstallUpdate = { permMsg ->
                                vm.downloadAndInstallUpdate(context, permMsg)
                            },
                            onStartServer = { id, toast -> vm.startServer(id, toast) },
                            onStopServer = { id, toast -> vm.stopServer(id, toast) },
                            onRestartServer = { id, toast -> vm.restartServer(id, toast) },
                            onSaveWorld = { id, toast -> vm.saveWorld(id, toast) },
                            onOpenConsole = { id ->
                                navController.navigate("console/${Uri.encode(id)}")
                            },
                        )
                    }

                    composable("nodes") {
                        NodesScreen(
                            nodes = uiState.nodes,
                            activeNodeId = uiState.activeNodeId,
                            canGoBack = navController.previousBackStackEntry != null,
                            onBack = { navController.popBackStack() },
                            onSelectNode = { vm.selectNode(it) },
                            onDeleteNode = { vm.deleteNode(it) },
                            onProbePairing = { lan, wan, key -> vm.probeForPairing(lan, wan, key) },
                            onSaveNode = { vm.saveNode(it) },
                            onCheckUpdates = {
                                navController.popBackStack()
                                vm.checkForUpdates(
                                    manual = true,
                                    latestToast = latestToastFmt,
                                    failedPrefix = checkFailedFmt,
                                )
                            },
                        )
                    }

                    composable(
                        route = "console/{profileId}",
                        arguments = listOf(navArgument("profileId") { type = NavType.StringType }),
                    ) { backStackEntry ->
                        val profileId = Uri.decode(backStackEntry.arguments?.getString("profileId").orEmpty())
                        val profile = uiState.profiles.firstOrNull { it.id == profileId }
                        val snapshot = uiState.snapshots[profileId]
                        val logs = uiState.consoleLogs[profileId].orEmpty()
                        ConsoleScreen(
                            profile = profile,
                            snapshot = snapshot,
                            logs = logs,
                            commandHistory = uiState.commandHistory,
                            onBack = { navController.popBackStack() },
                            onLoadHistory = { vm.loadConsoleHistory(profileId) },
                            onClearLogs = { vm.clearLocalConsole(profileId) },
                            onSendCommand = { cmd, toast -> vm.sendCommand(profileId, cmd, toast) },
                        )
                    }
                }
            }
        }
    }
}
