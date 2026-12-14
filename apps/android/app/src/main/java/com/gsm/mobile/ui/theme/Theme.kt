package com.gsm.mobile.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

object GsmColors {
    val Background = Color(0xFF0B1020)
    val Surface = Color(0xFF131B2E)
    val SurfaceVariant = Color(0xFF1B2540)
    val Border = Color(0xFF283556)
    val Primary = Color(0xFF38BDF8)
    val OnPrimary = Color(0xFF06131F)
    val TextPrimary = Color(0xFFF1F5F9)
    val TextMuted = Color(0xFF94A3B8)

    val Online = Color(0xFF22C55E)
    val Starting = Color(0xFFF59E0B)
    val Closing = Color(0xFFEAB308)
    val Offline = Color(0xFFEF4444)
    val Warn = Color(0xFFFBBF24)
    val Error = Color(0xFFF87171)
}

private val GsmDarkColorScheme = darkColorScheme(
    primary = GsmColors.Primary,
    onPrimary = GsmColors.OnPrimary,
    secondary = Color(0xFF818CF8),
    background = GsmColors.Background,
    onBackground = GsmColors.TextPrimary,
    surface = GsmColors.Surface,
    onSurface = GsmColors.TextPrimary,
    surfaceVariant = GsmColors.SurfaceVariant,
    onSurfaceVariant = GsmColors.TextMuted,
    outline = GsmColors.Border,
    error = GsmColors.Offline,
    onError = Color.White,
)

@Composable
fun GsmMobileTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = GsmDarkColorScheme,
        content = content,
    )
}
