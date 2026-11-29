package app.ownremote.client

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Region
import android.util.Base64
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import kotlin.math.ceil
import kotlin.math.floor

internal enum class CursorSizeMode(val prefValue: String, val label: String) {
    DESKTOP("desktop", "桌面原比例（推荐）"),
    SMALL("small", "偏小（0.8×）"),
    UU_FIXED("uu_fixed", "UU 标准（20 dp）"),
    LARGE("large", "偏大清晰（26 dp）");

    companion object {
        fun fromPref(value: String?): CursorSizeMode =
            entries.firstOrNull { it.prefValue == value } ?: DESKTOP
    }
}

internal data class CursorRenderMetrics(
    val widthPx: Float,
    val heightPx: Float,
    val hotspotXPx: Float,
    val hotspotYPx: Float,
)

// Computes rendered cursor box & hotspot in Android screen pixels.
// - DESKTOP (default): matches true 1:1 desktop proportion (`bitmapPx * viewportHeight / hostDisplayHeight`)
//   with a gentle readability floor/ceiling so cursors stay crisp in portrait and zoomed views.
// - SMALL: 0.8x of desktop proportion for users preferring a compact pointer.
// - UU_FIXED: exact UU Remote 4.49.0 PointerMouseView formula (`dp((bitmapDim / dpi) * 20 / 32)`).
// - LARGE: fixed 26 dp high-visibility pointer.
internal fun computeCursorRenderMetrics(
    bitmapWidth: Int,
    bitmapHeight: Int,
    hotspotX: Int,
    hotspotY: Int,
    hostDisplayScale: Float,
    phoneDensity: Float,
    maxDimensionPx: Float = Float.POSITIVE_INFINITY,
    hostDisplayHeightPx: Int = 0,
    viewportHeightPx: Float = 0f,
    sizeMode: CursorSizeMode = CursorSizeMode.DESKTOP,
): CursorRenderMetrics {
    val dpi = if (hostDisplayScale.isFinite()) hostDisplayScale.coerceIn(1f, 4f) else 1f
    val density = if (phoneDensity.isFinite() && phoneDensity > 0f) phoneDensity else 1f
    val safeW = bitmapWidth.coerceAtLeast(1)
    val safeH = bitmapHeight.coerceAtLeast(1)
    val hasDesktopScale = hostDisplayHeightPx > 0 && viewportHeightPx.isFinite() && viewportHeightPx > 0f

    var rawW: Float
    var rawH: Float
    when (sizeMode) {
        CursorSizeMode.DESKTOP, CursorSizeMode.SMALL -> {
            val factor = if (sizeMode == CursorSizeMode.SMALL) 0.8f else 1f
            if (hasDesktopScale) {
                val ratio = (viewportHeightPx / hostDisplayHeightPx.toFloat()) * factor
                rawW = safeW * ratio
                rawH = safeH * ratio
                val minBoxPx = (if (sizeMode == CursorSizeMode.SMALL) 9f else 11f) * density
                val maxBoxPx = (if (sizeMode == CursorSizeMode.SMALL) 24f else 30f) * density
                val peakRaw = maxOf(rawW, rawH)
                if (peakRaw > 0f) {
                    val clampedPeak = peakRaw.coerceIn(minBoxPx, maxBoxPx)
                    val adjust = clampedPeak / peakRaw
                    rawW *= adjust
                    rawH *= adjust
                }
            } else {
                val fallbackDp = if (sizeMode == CursorSizeMode.SMALL) 12f else 15f
                rawW = (safeW / dpi) * (fallbackDp / 32f) * density
                rawH = (safeH / dpi) * (fallbackDp / 32f) * density
            }
        }
        CursorSizeMode.UU_FIXED -> {
            rawW = (safeW / dpi) * (20f / 32f) * density
            rawH = (safeH / dpi) * (20f / 32f) * density
        }
        CursorSizeMode.LARGE -> {
            rawW = (safeW / dpi) * (26f / 32f) * density
            rawH = (safeH / dpi) * (26f / 32f) * density
        }
    }

    val peak = maxOf(rawW, rawH)
    val fit = if (maxDimensionPx.isFinite() && maxDimensionPx > 0f && peak > maxDimensionPx) {
        maxDimensionPx / peak
    } else 1f
    val drawW = (rawW * fit).coerceAtLeast(1f)
    val drawH = (rawH * fit).coerceAtLeast(1f)
    val hotX = (hotspotX.toFloat() / safeW) * drawW
    val hotY = (hotspotY.toFloat() / safeH) * drawH
    return CursorRenderMetrics(drawW, drawH, hotX, hotY)
}

internal fun computeFallbackCursorSizePx(
    hostDisplayScale: Float,
    phoneDensity: Float,
    maxDimensionPx: Float,
    hostDisplayHeightPx: Int,
    viewportHeightPx: Float,
    sizeMode: CursorSizeMode,
): Float {
    val dpi = if (hostDisplayScale.isFinite()) hostDisplayScale.coerceIn(1f, 4f) else 1f
    val density = if (phoneDensity.isFinite() && phoneDensity > 0f) phoneDensity else 1f
    val hasDesktopScale = hostDisplayHeightPx > 0 && viewportHeightPx.isFinite() && viewportHeightPx > 0f
    val base = when (sizeMode) {
        CursorSizeMode.DESKTOP -> if (hasDesktopScale) {
            (26f * dpi * viewportHeightPx / hostDisplayHeightPx.toFloat()).coerceIn(11f * density, 26f * density)
        } else 15f * density
        CursorSizeMode.SMALL -> if (hasDesktopScale) {
            (21f * dpi * viewportHeightPx / hostDisplayHeightPx.toFloat()).coerceIn(9f * density, 22f * density)
        } else 12f * density
        CursorSizeMode.UU_FIXED -> 20f * density
        CursorSizeMode.LARGE -> 26f * density
    }
    return base.coerceAtMost(maxDimensionPx).coerceAtLeast(1f)
}

internal class RemoteCursorView(context: Context, private val viewport: () -> VideoViewport?) : FrameLayout(context) {
    private data class DecodedBitmap(
        val bitmap: Bitmap,
        val hotspotX: Int,
        val hotspotY: Int,
    )

    private val density = resources.displayMetrics.density
    private val iconOrigin = maxOf(ceil(64f * density).toInt(), CursorBitmapPacket.maxDimension * 2)
    private var bounds: VideoViewport? = null
    private val bitmapDest = RectF()
    private val windowLocation = IntArray(2)
    var hostDisplayScale: Float = 1f
        set(value) {
            val normalized = if (value.isFinite()) value.coerceIn(1f, 4f) else 1f
            if (field == normalized) return
            field = normalized
            icon.invalidate()
        }
    var hostDisplayHeightPx: Int = 0
        set(value) {
            val normalized = value.coerceAtLeast(0)
            if (field == normalized) return
            field = normalized
            icon.invalidate()
        }
    var sizeMode: CursorSizeMode = CursorSizeMode.DESKTOP
        set(value) {
            if (field == value) return
            field = value
            icon.invalidate()
        }

    private val icon = object : View(context) {
        override fun onDraw(canvas: Canvas) {
            val point = position ?: return
            val vpHeight = bounds?.height ?: 0f
            val maxDim = bounds?.let { (minOf(it.width, it.height) / 4f).coerceAtLeast(12f * density) }
                ?: (64f * density)
            canvas.save()
            canvas.translate(iconOrigin.toFloat(), iconOrigin.toFloat())
            val custom = point.bitmapId?.let { bitmaps[it] }
            if (custom != null) {
                val metrics = computeCursorRenderMetrics(
                    bitmapWidth = custom.bitmap.width,
                    bitmapHeight = custom.bitmap.height,
                    hotspotX = custom.hotspotX,
                    hotspotY = custom.hotspotY,
                    hostDisplayScale = hostDisplayScale,
                    phoneDensity = density,
                    maxDimensionPx = maxDim,
                    hostDisplayHeightPx = hostDisplayHeightPx,
                    viewportHeightPx = vpHeight,
                    sizeMode = sizeMode,
                )
                bitmapDest.set(
                    -metrics.hotspotXPx,
                    -metrics.hotspotYPx,
                    metrics.widthPx - metrics.hotspotXPx,
                    metrics.heightPx - metrics.hotspotYPx,
                )
                canvas.drawBitmap(custom.bitmap, null, bitmapDest, bitmapPaint)
            } else {
                val fallbackSize = computeFallbackCursorSizePx(
                    hostDisplayScale = hostDisplayScale,
                    phoneDensity = density,
                    maxDimensionPx = maxDim,
                    hostDisplayHeightPx = hostDisplayHeightPx,
                    viewportHeightPx = vpHeight,
                    sizeMode = sizeMode,
                )
                val vectorScale = fallbackSize / 24f
                canvas.scale(vectorScale, vectorScale)
                drawShape(canvas, point.shape)
            }
            canvas.restore()
        }
    }
    var position: RemoteCursorPosition? = null
        set(value) {
            if (field == value) return
            val iconChanged = field?.shape != value?.shape || field?.bitmapId != value?.bitmapId
            field = value
            if (iconChanged) icon.invalidate()
            moveIcon()
        }

    private val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        strokeJoin = Paint.Join.ROUND
        strokeCap = Paint.Cap.ROUND
    }
    private val bitmapPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
    private val path = Path()
    private val bitmaps = LinkedHashMap<String, DecodedBitmap>(16, 0.75f, true)

    init {
        isClickable = false
        isFocusable = false
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        icon.visibility = INVISIBLE
        addView(icon, LayoutParams(iconOrigin * 2, iconOrigin * 2, Gravity.TOP or Gravity.LEFT))
    }

    fun updateViewport() {
        val next = viewport()
        if (next != bounds) {
            bounds = next
            clipBounds = next?.let {
                Rect(floor(it.left).toInt(), floor(it.top).toInt(),
                    ceil(it.left + it.width).toInt(), ceil(it.top + it.height).toInt())
            }
            icon.invalidate()
        }
        moveIcon()
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        updateViewport()
    }

    override fun gatherTransparentRegion(region: Region?): Boolean {
        if (region != null && visibility == VISIBLE && icon.visibility == VISIBLE && width > 0 && height > 0) {
            // RemoteCursorView moves its cursor child via translationX/Y without triggering layout
            // passes. Exclude the full cursor overlay bounds from any underlying SurfaceView
            // transparent region while the cursor is visible so SurfaceFlinger/HWC never culls it.
            getLocationInWindow(windowLocation)
            region.op(
                windowLocation[0],
                windowLocation[1],
                windowLocation[0] + width,
                windowLocation[1] + height,
                Region.Op.DIFFERENCE,
            )
        }
        return true
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        if (icon.visibility == VISIBLE) parent?.requestTransparentRegion(this)
    }

    private fun setIconVisible(visible: Boolean) {
        val next = if (visible) VISIBLE else INVISIBLE
        if (icon.visibility == next) return
        icon.visibility = next
        parent?.requestTransparentRegion(this)
    }

    private fun moveIcon() {
        val point = position
        val viewport = bounds
        if (point == null || viewport == null) {
            setIconVisible(false)
            return
        }
        val x = viewport.left + point.x * viewport.width
        val y = viewport.top + point.y * viewport.height
        if (x !in -1f..(width.toFloat() + 1f) || y !in -1f..(height.toFloat() + 1f)) {
            setIconVisible(false)
            return
        }
        icon.translationX = x - iconOrigin
        icon.translationY = y - iconOrigin
        setIconVisible(true)
    }

    fun putBitmap(packet: CursorBitmapPacket) {
        if (bitmaps.containsKey(packet.id)) return
        val bytes = runCatching { Base64.decode(packet.pngBase64, Base64.DEFAULT) }.getOrNull() ?: return
        val options = BitmapFactory.Options().apply { inScaled = false }
        val decoded = runCatching { BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options) }.getOrNull() ?: return
        if (decoded.width != packet.width || decoded.height != packet.height) {
            decoded.recycle()
            return
        }
        if (bitmaps.size >= CursorBitmapPacket.maxCachedBitmaps) {
            val iterator = bitmaps.entries.iterator()
            val oldest = iterator.next().key
            iterator.remove()
            if (position?.bitmapId == oldest) icon.invalidate()
        }
        bitmaps[packet.id] = DecodedBitmap(decoded, packet.hotspotX, packet.hotspotY)
        if (position?.bitmapId == packet.id) icon.invalidate()
    }

    fun clearBitmaps() {
        bitmaps.clear()
        icon.invalidate()
    }

    override fun onDetachedFromWindow() {
        clearBitmaps()
        super.onDetachedFromWindow()
    }

    private fun drawShape(canvas: Canvas, shape: CursorShape) {
        path.rewind()
        val filled = when (shape) {
            CursorShape.ARROW -> {
                polygon(0f, 0f, 0f, 18f, 5f, 13f, 9f, 21f, 12f, 20f, 8f, 12f, 15f, 12f)
                true
            }
            CursorShape.HAND -> {
                polygon(0f, 0f, 3f, 0f, 3f, 7f, 5f, 7f, 5f, 5f, 8f, 5f, 8f, 7f, 11f, 7f, 11f, 9f,
                    14f, 9f, 14f, 15f, 11f, 20f, 2f, 20f, -3f, 13f, -3f, 10f, 0f, 12f)
                true
            }
            CursorShape.IBEAM -> {
                line(-4f, -8f, 4f, -8f)
                line(0f, -8f, 0f, 8f)
                line(-4f, 8f, 4f, 8f)
                false
            }
            CursorShape.WAIT, CursorShape.FORBIDDEN -> {
                path.addCircle(0f, 0f, 8f, Path.Direction.CW)
                if (shape == CursorShape.WAIT) {
                    line(0f, -4f, 0f, 0f)
                    line(0f, 0f, 4f, 2f)
                } else line(-5f, 5f, 5f, -5f)
                false
            }
            CursorShape.CROSSHAIR -> {
                line(-9f, 0f, 9f, 0f)
                line(0f, -9f, 0f, 9f)
                false
            }
            CursorShape.SIZE_NS, CursorShape.SIZE_EW, CursorShape.SIZE_NESW, CursorShape.SIZE_NWSE, CursorShape.MOVE -> {
                when (shape) {
                    CursorShape.SIZE_NS -> canvas.rotate(90f)
                    CursorShape.SIZE_NESW -> canvas.rotate(-45f)
                    CursorShape.SIZE_NWSE -> canvas.rotate(45f)
                    else -> Unit
                }
                horizontalArrows()
                if (shape == CursorShape.MOVE) {
                    line(0f, -9f, 0f, 9f)
                    line(-4f, -5f, 0f, -9f)
                    line(0f, -9f, 4f, -5f)
                    line(-4f, 5f, 0f, 9f)
                    line(0f, 9f, 4f, 5f)
                }
                false
            }
        }
        paint.style = Paint.Style.STROKE
        paint.strokeWidth = if (filled) 2f else 3.5f
        paint.color = Color.BLACK
        canvas.drawPath(path, paint)
        paint.style = if (filled) Paint.Style.FILL else Paint.Style.STROKE
        paint.strokeWidth = 1.4f
        paint.color = Color.WHITE
        canvas.drawPath(path, paint)
    }

    private fun horizontalArrows() {
        line(-9f, 0f, 9f, 0f)
        line(-5f, -4f, -9f, 0f)
        line(-9f, 0f, -5f, 4f)
        line(5f, -4f, 9f, 0f)
        line(9f, 0f, 5f, 4f)
    }

    private fun polygon(vararg coordinates: Float) {
        path.moveTo(coordinates[0], coordinates[1])
        for (index in 2 until coordinates.size step 2) path.lineTo(coordinates[index], coordinates[index + 1])
        path.close()
    }

    private fun line(fromX: Float, fromY: Float, toX: Float, toY: Float) {
        path.moveTo(fromX, fromY)
        path.lineTo(toX, toY)
    }
}
