package app.ownremote.client

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.view.View
import android.view.ViewConfiguration
import kotlin.math.hypot

internal class ViewerAnnotationView(
    context: Context,
    private val viewport: () -> VideoViewport?,
    private val changed: (List<InkPoint>) -> Unit,
) : View(context) {
    private val path = Path()
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.rgb(255, 112, 72)
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
        strokeWidth = 3f * resources.displayMetrics.density
    }
    private val points = ArrayList<InkPoint>()
    private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
    private var pendingStart: InkPoint? = null
    private var drawing = false

    init {
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
    }

    fun start(x: Float, y: Float) {
        val current = viewport() ?: return
        if (x < current.left || y < current.top || x > current.left + current.width || y > current.top + current.height) return
        pendingStart = InkPoint(x, y)
    }

    fun append(x: Float, y: Float, final: Boolean = false) {
        val current = viewport() ?: return
        val start = pendingStart
        if (start != null) {
            if (!final && hypot(x - start.x, y - start.y) < touchSlop) return
            pendingStart = null
            points.clear()
            points.add(normalized(start.x, start.y, current))
            drawing = true
            changed(points)
            invalidate()
        }
        if (!drawing) return
        val point = normalized(x, y, current)
        if (points.lastOrNull() == point) return
        if (points.size == maxPoints) {
            // Keep room for the rest of a long gesture while retaining its earlier shape.
            for (index in 1 until maxPoints / 2) points[index] = points[index * 2]
            points.subList(maxPoints / 2, points.size).clear()
        }
        points.add(point)
        changed(points)
        invalidate()
    }

    fun finish() {
        pendingStart = null
        drawing = false
    }

    fun clear(publish: Boolean = true) {
        finish()
        points.clear()
        if (publish) changed(points)
        invalidate()
    }

    private fun normalized(x: Float, y: Float, current: VideoViewport) = InkPoint(
        ((x - current.left) / current.width).coerceIn(0f, 1f),
        ((y - current.top) / current.height).coerceIn(0f, 1f),
    )

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        val current = viewport() ?: return
        if (points.isEmpty()) return
        canvas.save()
        canvas.clipRect(current.left, current.top, current.left + current.width, current.top + current.height)
        val first = points.first()
        val x = current.left + first.x * current.width
        val y = current.top + first.y * current.height
        if (points.size == 1) {
            canvas.drawPoint(x, y, paint)
        } else {
            path.rewind()
            path.moveTo(x, y)
            for (index in 1 until points.size) {
                val (px, py) = points[index]
                path.lineTo(current.left + px * current.width, current.top + py * current.height)
            }
            canvas.drawPath(path, paint)
        }
        canvas.restore()
    }

    private companion object {
        const val maxPoints = 4_096
    }
}
