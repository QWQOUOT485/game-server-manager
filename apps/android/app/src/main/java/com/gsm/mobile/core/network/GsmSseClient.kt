package com.gsm.mobile.core.network

import com.gsm.mobile.core.crypto.HmacAuthInterceptor
import com.gsm.mobile.core.crypto.InsecureWanHttpException
import com.gsm.mobile.core.crypto.LanOnlyHttpInterceptor
import com.gsm.mobile.core.crypto.TlsPinMismatchException
import com.gsm.mobile.core.crypto.TlsPinning
import com.gsm.mobile.core.crypto.UrlValidator
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.isActive
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.sse.EventSource
import okhttp3.sse.EventSourceListener
import okhttp3.sse.EventSources
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine

sealed class GsmSseEvent {
    data object Connected : GsmSseEvent()
    data class Init(val payload: SseInitPayload) : GsmSseEvent()
    data class Snapshot(val snapshot: ServerSnapshotDto) : GsmSseEvent()
    data class StateChanged(val payload: SseStateChangedPayload) : GsmSseEvent()
    data class Console(val entry: ConsoleEntryDto) : GsmSseEvent()
    data class Crash(val payload: SseCrashPayload) : GsmSseEvent()
    data class Profiles(val payload: SseProfilesPayload) : GsmSseEvent()
    data class Heartbeat(val payload: SseHeartbeatPayload) : GsmSseEvent()
    data class AuthFailed(val statusCode: Int, val message: String) : GsmSseEvent()
    data class TlsMismatch(val message: String) : GsmSseEvent()
    data class Disconnected(val reason: String?, val retryingInMs: Long) : GsmSseEvent()
}

class GsmSseClient(
    private val baseHttpClient: OkHttpClient = OkHttpClient(),
) {
    fun observeEvents(
        baseUrl: String,
        pairingKey: String,
        tlsFingerprint: String?,
    ): Flow<GsmSseEvent> = channelFlow {
        var backoffMs = 1_000L
        while (isActive) {
            val stopLoop = suspendCancellableCoroutine<Boolean> { cont ->
                val builder = baseHttpClient.newBuilder()
                    .connectTimeout(8, TimeUnit.SECONDS)
                    .readTimeout(0, TimeUnit.MILLISECONDS)
                    .addInterceptor(LanOnlyHttpInterceptor())
                    .addInterceptor(HmacAuthInterceptor({ pairingKey }))

                if (baseUrl.startsWith("https://", ignoreCase = true) && !tlsFingerprint.isNullOrBlank()) {
                    TlsPinning.applyPinnedTls(builder, tlsFingerprint)
                }

                val sseClient = builder.build()
                val req = Request.Builder()
                    .url("${UrlValidator.normalizeBaseUrl(baseUrl)}/api/v1/events?scope=hub")
                    .header("Accept", "text/event-stream")
                    .get()
                    .build()

                val factory = EventSources.createFactory(sseClient)
                val listener = object : EventSourceListener() {
                    override fun onOpen(eventSource: EventSource, response: Response) {
                        backoffMs = 1_000L
                        trySend(GsmSseEvent.Connected)
                    }

                    override fun onEvent(
                        eventSource: EventSource,
                        id: String?,
                        type: String?,
                        data: String,
                    ) {
                        runCatching {
                            when (type) {
                                "init" -> trySend(GsmSseEvent.Init(GsmJson.decodeFromString(data)))
                                "snapshot" -> trySend(GsmSseEvent.Snapshot(GsmJson.decodeFromString(data)))
                                "state" -> trySend(GsmSseEvent.StateChanged(GsmJson.decodeFromString(data)))
                                "console" -> trySend(GsmSseEvent.Console(GsmJson.decodeFromString(data)))
                                "crash" -> trySend(GsmSseEvent.Crash(GsmJson.decodeFromString(data)))
                                "profiles" -> trySend(GsmSseEvent.Profiles(GsmJson.decodeFromString(data)))
                                "heartbeat" -> trySend(GsmSseEvent.Heartbeat(GsmJson.decodeFromString(data)))
                                else -> Unit
                            }
                        }
                    }

                    override fun onClosed(eventSource: EventSource) {
                        if (cont.isActive) cont.resume(false)
                    }

                    override fun onFailure(
                        eventSource: EventSource,
                        t: Throwable?,
                        response: Response?,
                    ) {
                        val code = response?.code
                        if (code == 401 || code == 403) {
                            trySend(GsmSseEvent.AuthFailed(code, "Authentication rejected ($code)"))
                            if (cont.isActive) cont.resume(true)
                            return
                        }
                        val tlsCause = findTlsCause(t)
                        if (tlsCause != null) {
                            trySend(GsmSseEvent.TlsMismatch(tlsCause.message ?: "TLS verification failed"))
                            if (cont.isActive) cont.resume(true)
                            return
                        }
                        trySend(GsmSseEvent.Disconnected(t?.message ?: response?.message, backoffMs))
                        if (cont.isActive) cont.resume(false)
                    }
                }

                val source = factory.newEventSource(req, listener)
                cont.invokeOnCancellation { source.cancel() }
            }

            if (stopLoop || !isActive) break
            delay(backoffMs)
            backoffMs = (backoffMs * 2).coerceAtMost(30_000L)
        }
    }

    private fun findTlsCause(err: Throwable?): Throwable? {
        var cur: Throwable? = err
        var depth = 0
        while (cur != null && depth < 10) {
            if (cur is TlsPinMismatchException ||
                cur is SSLPeerUnverifiedException ||
                cur is InsecureWanHttpException
            ) {
                return cur
            }
            cur = cur.cause
            depth++
        }
        return null
    }
}
