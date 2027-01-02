package io.yaver.tv.ui

import android.animation.ValueAnimator
import android.os.Build
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.FastOutLinearInEasing
import androidx.compose.animation.core.LinearOutSlowInEasing
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

private val Rust = Color(0xFFB8431A)
private val Cream = Color(0xFFF6F2EA)
private val Mark = 160.dp
private val Overshoot = CubicBezierEasing(0.34f, 1.56f, 0.64f, 1f)

/**
 * The opening: sunrise on the PC screen, the same as on the phone (YaverSplash.tsx) and Apple TV.
 * Lies over the app, which loads underneath; takes no focus. Its first frame is drawable/launch_screen.
 */
@Composable
fun AwakeOpening(onDone: () -> Unit) {
    val sun = remember { Animatable(1f) }
    val rays = remember { Animatable(1f) }
    val wave = remember { Animatable(0f) }
    val pop = remember { Animatable(1f) }
    val name = remember { Animatable(0f) }
    val leave = remember { Animatable(0f) }
    val still = remember { Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !ValueAnimator.areAnimatorsEnabled() }

    LaunchedEffect(Unit) {
        if (still) {
            name.snapTo(1f)
            delay(500)
        } else {
            launch { rays.animateTo(0f, tween(110)) }
            launch { pop.animateTo(0.84f, tween(160)) }
            sun.animateTo(0f, tween(160, easing = FastOutLinearInEasing))
            launch { sun.animateTo(1f, tween(420, easing = Overshoot)) }
            launch { pop.animateTo(1f, spring(dampingRatio = 0.45f, stiffness = 260f)) }
            delay(190)
            launch { rays.animateTo(1f, tween(380, easing = Overshoot)) }
            launch { wave.animateTo(1f, tween(700, easing = LinearOutSlowInEasing)) }
            launch { name.animateTo(1f, tween(320)) }
            delay(800)
            leave.animateTo(1f, tween(340, easing = FastOutLinearInEasing))
        }
        onDone()
    }

    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        Canvas(Modifier.fillMaxSize()) {
            val out = leave.value
            drawRect(Rust, alpha = (1.5f * (1f - out)).coerceIn(0f, 1f))
            val side = Mark.toPx()
            if (wave.value > 0f && out == 0f) {
                drawCircle(Cream, radius = side * 0.65f * (0.4f + 4.6f * wave.value), alpha = 0.3f * (1f - wave.value))
            }
            scale(pop.value + 6f * out) {
                translate((size.width - side) / 2, (size.height - side) / 2) {
                    mark(side / 100f, sun.value, rays.value, (1.8f * (1f - out)).coerceIn(0f, 1f))
                }
            }
        }
        Text(
            "AwakePC", color = Cream, fontSize = 40.sp, fontWeight = FontWeight.Bold,
            modifier = Modifier.offset(y = Mark * 0.72f).graphicsLayer {
                alpha = (name.value * (1f - 3f * leave.value)).coerceIn(0f, 1f)
                translationY = (1f - name.value) * 14.dp.toPx()
            },
        )
    }
}

/** The mark on its 100 x 100 field (brand/make_icons.py). */
private fun DrawScope.mark(u: Float, sun: Float, rays: Float, alpha: Float) {
    drawRoundRect(Cream, Offset(8 * u, 12 * u), Size(84 * u, 60 * u), CornerRadius(11 * u), alpha = alpha)
    drawRoundRect(Cream, Offset(31 * u, 80 * u), Size(38 * u, 8 * u), CornerRadius(4 * u), alpha = alpha)
    // Cut at the horizon, so the sun comes up from behind it.
    clipRect(8 * u, 12 * u, 92 * u, 58 * u) {
        drawCircle(Rust, 17 * u, Offset(50 * u, (58 + 20 * (1 - sun)) * u), alpha = alpha)
    }
    if (rays <= 0.02f) return
    for ((a, b) in Rays) {
        val middle = (a + b) / 2f
        val half = (b - a) / 2f * rays
        drawLine(Rust, (middle - half) * u, (middle + half) * u, 4.5f * u * rays, StrokeCap.Round, alpha = alpha)
    }
}

private val Rays = listOf(
    Offset(50f, 24f) to Offset(50f, 31f),
    Offset(29.5f, 32.5f) to Offset(34.5f, 37.5f),
    Offset(70.5f, 32.5f) to Offset(65.5f, 37.5f),
)
