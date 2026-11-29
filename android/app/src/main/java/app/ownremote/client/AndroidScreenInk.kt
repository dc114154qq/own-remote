package app.ownremote.client

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PixelFormat
import android.os.Build
import android.provider.Settings
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import org.json.JSONObject

internal const val androidShareDisplay = "android-screen"
private val inkToken = Regex("[0-9a-f]{32}")

internal class AndroidScreenInk(private val context: Context, private val send: (JSONObject) -> Boolean) {
    private val windows = context.getSystemService(WindowManager::class.java)
    private var overlay: InkView? = null
    private var request: String? = null
    private var epoch: String? = null
    private var sequence = 0L
    private var availableTokens = 4.0
    private var lastPacket = 0L
    private var lastOpen = -1_000L

    fun handle(packet: JSONObject, size: Int, now: Long) {
        if (folderWireInteger(packet.opt("v")) != 1L || size > 2048) return
        when (packet.opt("type")) {
            "view-ink-hello" -> {
                val next = (packet.opt("request") as? String)?.takeIf(inkToken::matches) ?: return
                val current = epoch
                if (request == next && current != null) {
                    send(ready(next, current))
                } else if (request == null && now - lastOpen >= 750 && Settings.canDrawOverlays(context)) {
                    lastOpen = now
                    val host = InkView(context)
                    val params = WindowManager.LayoutParams(-1, -1, WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
                        WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE or
                            WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN or WindowManager.LayoutParams.FLAG_SECURE,
                        PixelFormat.TRANSLUCENT)
                    params.gravity = Gravity.TOP or Gravity.START
                    params.alpha = .75f
                    if (Build.VERSION.SDK_INT >= 28) params.layoutInDisplayCutoutMode =
                        WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                    if (Build.VERSION.SDK_INT >= 30) params.setFitInsetsTypes(0)
                    if (runCatching { windows.addView(host, params) }.isFailure) return
                    overlay = host
                    request = next
                    epoch = randomInkRequest()
                    sequence = 0
                    availableTokens = 4.0
                    lastPacket = now
                    send(ready(next, checkNotNull(epoch)))
                }
            }
            "view-ink-end" -> if (request != null && packet.opt("request") == request) clear(false)
            "view-ink" -> {
                if (epoch == null || packet.opt("epoch") != epoch || packet.opt("display") != androidShareDisplay) return
                val seq = folderWireInteger(packet.opt("seq"))?.takeIf { it > sequence && it <= 0xffff_ffffL } ?: return
                val points = packet.optJSONArray("points")?.takeIf { it.length() <= 128 } ?: return
                val normalized = ArrayList<Pair<Int, Int>>(points.length())
                for (index in 0 until points.length()) {
                    val point = points.optJSONArray(index)?.takeIf { it.length() == 2 } ?: return
                    val x = folderWireInteger(point.opt(0))?.takeIf { it in 0..4095 } ?: return
                    val y = folderWireInteger(point.opt(1))?.takeIf { it in 0..4095 } ?: return
                    normalized.add(x.toInt() to y.toInt())
                }
                sequence = seq
                availableTokens = minOf(4.0, availableTokens + (now - lastPacket).coerceAtLeast(0) * .008)
                lastPacket = now
                if (availableTokens < 1.0 && normalized.isNotEmpty()) return
                availableTokens = (availableTokens - 1).coerceAtLeast(0.0)
                overlay?.update(normalized)
            }
        }
    }

    fun clear(notify: Boolean = true) {
        val active = request
        request = null
        epoch = null
        overlay?.let { runCatching { windows.removeViewImmediate(it) } }
        overlay = null
        if (active != null && notify) send(JSONObject().put("type", "view-ink-stop").put("v", 1).put("request", active))
    }

    private fun ready(request: String, epoch: String) = JSONObject().put("type", "view-ink-ready").put("v", 1)
        .put("request", request).put("epoch", epoch).put("display", androidShareDisplay)

    private class InkView(context: Context) : View(context) {
        private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.rgb(255, 186, 66)
            strokeCap = Paint.Cap.ROUND
            strokeJoin = Paint.Join.ROUND
            strokeWidth = 4 * resources.displayMetrics.density
            style = Paint.Style.STROKE
        }
        private val path = Path()
        private var points = emptyList<Pair<Int, Int>>()

        fun update(value: List<Pair<Int, Int>>) {
            points = value
            invalidate()
        }

        override fun onDraw(canvas: Canvas) {
            val first = points.firstOrNull() ?: return
            val x = first.first * width / 4095f
            val y = first.second * height / 4095f
            if (points.size == 1) {
                canvas.drawPoint(x, y, paint)
                return
            }
            path.reset()
            path.moveTo(x, y)
            for (index in 1 until points.size) {
                val (px, py) = points[index]
                path.lineTo(px * width / 4095f, py * height / 4095f)
            }
            canvas.drawPath(path, paint)
        }
    }
}
