package app.ownremote.client

import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

internal fun pointerMoveInterval(refreshHz: Float): Long =
    refreshHz.takeIf { it.isFinite() && it >= 60f }
        ?.let { (1_000f / it.coerceAtMost(120f)).toLong() } ?: 16L

// Move a covered typing anchor into the visible area while keeping the frame bottom
// at or below the keyboard's top edge.
internal fun computeKeyboardShiftY(
    viewerHeight: Int,
    keyboardHeightPx: Float,
    frameBottomPx: Float,
    anchorYPx: Float?,
): Float {
    if (viewerHeight <= 0 || !keyboardHeightPx.isFinite() || keyboardHeightPx <= 0f) return 0f
    if (!frameBottomPx.isFinite() || frameBottomPx <= 0f) return 0f
    val keyboardTopY = (viewerHeight.toFloat() - keyboardHeightPx).coerceAtLeast(0f)
    val focusY = anchorYPx?.takeIf { it.isFinite() } ?: frameBottomPx
    if (focusY <= keyboardTopY || focusY > frameBottomPx) return 0f
    val desired = (keyboardTopY / 2f) - focusY
    val minShift = (keyboardTopY - frameBottomPx).coerceAtMost(0f)
    return max(desired, minShift).coerceAtMost(0f)
}

internal enum class TouchMode { TOUCHPAD, DIRECT, NATIVE_TOUCH }
internal enum class DisplayFitMode { FIT, FILL }

internal data class VideoViewport(
    val left: Float,
    val top: Float,
    val width: Float,
    val height: Float,
)

internal data class PointerInsets(
    val left: Float = 0f,
    val top: Float = 0f,
    val right: Float = 0f,
    val bottom: Float = 0f,
)

internal data class TouchContact(
    val id: Int,
    val phase: String,
    val x: Float,
    val y: Float,
)

internal sealed class PointerAction {
    data class Move(val x: Float, val y: Float) : PointerAction()
    data class TouchpadMove(val x: Float, val y: Float, val localX: Float, val localY: Float) : PointerAction()
    data class Button(val button: Int, val down: Boolean, val x: Float, val y: Float) : PointerAction()
    data class RelMove(val dx: Int, val dy: Int) : PointerAction()
    data class RelButton(val button: Int, val down: Boolean) : PointerAction()
    data class Wheel(val deltaX: Float, val deltaY: Float) : PointerAction()
    data class Touch(val contacts: List<TouchContact>) : PointerAction()
}

internal class TouchInputEngine(
    private val tapSlopPx: Float,
    private val edgeMarginPx: Float,
    private val pointerTapSlopPx: Float = tapSlopPx,
    private val pointerPanMarginPx: Float = 8f,
    private val density: Float = 1f,
) {
    var mode: TouchMode = TouchMode.TOUCHPAD
        private set
    val longPressDelayMs: Long get() = if (mode == TouchMode.TOUCHPAD) 300L else 540L
    var fitMode: DisplayFitMode = DisplayFitMode.FIT
    var touchpadSensitivity: Float = 1.0f
    var capturedMouseSensitivity: Float = 1.0f
    var continuousRightClick: Boolean = false
        private set
    var touchpadDisplaySize: Pair<Int, Int>? = null
    var lastDirectX: Float = 0.5f
        private set
    var lastDirectY: Float = 0.5f
        private set
    var zoom: Float = 1f
        private set
    var panX: Float = 0f
        private set
    var panY: Float = 0f
        private set
    var keyboardShiftY: Float = 0f
        private set

    private var activePointer = false
    private var dragging = false
    private var rightHolding = false
    private var moved = false
    // The hold detector cancels at half the click tolerance. Cursor motion has no such threshold.
    private val pointerHoldSlopPx = (pointerTapSlopPx.toInt() / 2).toFloat()
    private var pointerHoldCanceled = false
    private var twoFingerActive = false
    private var twoFingerTapStartedAt: Long? = null
    private var twoFingerMoveStartedAt: Long? = null
    private var twoFingerScreenEdgePx = 0
    private var requestedPinchZoom = 1f
    private enum class TwoFingerIntent { PINCH, PAN, WHEEL }
    private var twoFingerIntent: TwoFingerIntent? = null
    private var downX = 0f
    private var downY = 0f
    private var lastX = 0f
    private var lastY = 0f
    private var remX = 0.0
    private var remY = 0.0
    private var downTime = 0L
    private var downNormX = 0.5f
    private var downNormY = 0.5f
    private var lastTwoX1 = 0f
    private var lastTwoY1 = 0f
    private var lastTwoX2 = 0f
    private var lastTwoY2 = 0f
    private var lastTwoDist = 0f
    private var longPressFired = false
    private val nativeSlotByPointer = LinkedHashMap<Int, Int>()
    private val activeNativeTouches = LinkedHashMap<Int, Pair<Float, Float>>()

    fun reset() {
        onCancel()
        continuousRightClick = false
        touchpadDisplaySize = null
        lastDirectX = 0.5f
        lastDirectY = 0.5f
        keyboardShiftY = 0f
        resetZoom()
    }

    fun setKeyboardShiftY(shiftY: Float) {
        keyboardShiftY = if (shiftY.isFinite()) shiftY.coerceAtMost(0f) else 0f
    }

    fun setContinuousRightClick(enabled: Boolean): List<PointerAction> {
        if (continuousRightClick == enabled) return emptyList()
        val actions = if (rightHolding) onCancel() else emptyList()
        continuousRightClick = enabled
        return actions
    }

    fun changeMode(next: TouchMode): List<PointerAction> {
        if (mode == next) return emptyList()
        val actions = onCancel()
        mode = next
        return actions
    }

    fun resetZoom() {
        zoom = 1f
        panX = 0f
        panY = 0f
    }

    fun applyZoomReset(startZoom: Float, startPanX: Float, startPanY: Float, fraction: Float) {
        val remaining = 1f - fraction
        zoom = 1f + (startZoom - 1f) * remaining
        panX = startPanX * remaining
        panY = startPanY * remaining
    }

    fun computeFittedSize(viewWidth: Int, viewHeight: Int, frameWidth: Int, frameHeight: Int, fit: DisplayFitMode = fitMode): Pair<Int, Int>? {
        if (viewWidth <= 0 || viewHeight <= 0 || frameWidth <= 0 || frameHeight <= 0) return null
        val scale = when (fit) {
            DisplayFitMode.FIT -> min(viewWidth.toFloat() / frameWidth, viewHeight.toFloat() / frameHeight)
            DisplayFitMode.FILL -> max(viewWidth.toFloat() / frameWidth, viewHeight.toFloat() / frameHeight)
        }
        val w = (frameWidth * scale).roundToInt().coerceAtLeast(1)
        val h = (frameHeight * scale).roundToInt().coerceAtLeast(1)
        return w to h
    }

    fun computeBaseViewport(viewWidth: Int, viewHeight: Int, frameWidth: Int, frameHeight: Int): VideoViewport? {
        val (baseW, baseH) = computeFittedSize(viewWidth, viewHeight, frameWidth, frameHeight) ?: return null
        val scaledW = baseW * zoom
        val scaledH = baseH * zoom
        val maxPanX = panLimit(scaledW, viewWidth)
        val maxPanY = panLimit(scaledH, viewHeight)
        panX = panX.coerceIn(-maxPanX, maxPanX)
        panY = panY.coerceIn(-maxPanY, maxPanY)
        val left = (viewWidth - scaledW) / 2f + panX
        val top = (viewHeight - scaledH) / 2f + panY
        return VideoViewport(left, top, scaledW, scaledH)
    }

    private fun panLimit(size: Float, viewSize: Int): Float =
        if (zoom == 1f) ((size - viewSize) / 2f).coerceAtLeast(0f) else abs(size - viewSize) / 2f

    fun computeViewport(viewWidth: Int, viewHeight: Int, frameWidth: Int, frameHeight: Int): VideoViewport? {
        val base = computeBaseViewport(viewWidth, viewHeight, frameWidth, frameHeight) ?: return null
        return if (keyboardShiftY == 0f) base else base.copy(top = base.top + keyboardShiftY)
    }

    private data class PointerAxis(val remote: Float, val local: Float, val pan: Float)

    fun unobstructedCenter(viewWidth: Int, viewHeight: Int, insets: PointerInsets = PointerInsets()): Pair<Float, Float> {
        val left = insets.left.coerceIn(0f, viewWidth.toFloat())
        val right = (viewWidth - insets.right).coerceIn(0f, viewWidth.toFloat())
        val top = insets.top.coerceIn(0f, viewHeight.toFloat())
        val bottom = (viewHeight - insets.bottom).coerceIn(0f, viewHeight.toFloat())
        val cx = if (right > left + 1f) (left + right) / 2f else viewWidth / 2f
        val cy = if (bottom > top + 1f) (top + bottom) / 2f else viewHeight / 2f
        return cx to cy
    }

    private fun movePointerAxis(
        position: Float, delta: Float, start: Float, size: Float, viewSize: Float,
        insetStart: Float, insetEnd: Float, carryCursorWithFrame: Boolean,
    ): PointerAxis {
        val end = start + size
        val current = start + position * size
        val rawSafeStart = insetStart.coerceIn(0f, viewSize)
        val rawSafeEnd = (viewSize - insetEnd).coerceIn(0f, viewSize)
        val safeStart = if (rawSafeEnd > rawSafeStart + 1f) rawSafeStart else 0f
        val safeEnd = if (rawSafeEnd > rawSafeStart + 1f) rawSafeEnd else viewSize
        if (delta == 0f && current in safeStart..safeEnd) return PointerAxis(position, position, 0f)
        val desired = (current + delta).coerceIn(start, end)
        val margin = pointerPanMarginPx.coerceAtMost((safeEnd - safeStart) / 2f)
        val visibleStart = if (start < -0.5f && current >= safeStart + margin) safeStart + margin else safeStart
        val visibleEnd = if (end > viewSize + 0.5f && current <= safeEnd - margin) safeEnd - margin else safeEnd
        val rawLow = max(start, visibleStart)
        val rawHigh = min(end, visibleEnd)
        val useInsets = rawLow <= rawHigh
        val low = if (useInsets) rawLow else max(start, 0f)
        val high = if (useInsets) rawHigh else min(end, viewSize)
        val clampStart = if (useInsets) safeStart else 0f
        val clampEnd = if (useInsets) safeEnd else viewSize
        val target = desired.coerceIn(low, high)
        // Pan by the part of the movement that crossed the visible edge, up to the frame edge.
        val pan = (target - desired).coerceIn(min(0f, viewSize - end), max(0f, -start))
        val localPoint = if (carryCursorWithFrame) (target + pan).coerceIn(clampStart, clampEnd) else target
        val local = ((localPoint - (start + pan)) / size).coerceIn(0f, 1f)
        val remote = if (carryCursorWithFrame) ((target - start) / size).coerceIn(0f, 1f) else local
        return PointerAxis(remote, local, pan)
    }

    fun moveLocalPointer(
        x: Float, y: Float, dx: Float, dy: Float, viewport: VideoViewport,
        viewWidth: Int, viewHeight: Int, carryCursorWithFrame: Boolean,
        insets: PointerInsets = PointerInsets(),
    ): PointerAction.TouchpadMove {
        val horizontal = movePointerAxis(x, dx, viewport.left, viewport.width, viewWidth.toFloat(),
            insets.left, insets.right, carryCursorWithFrame)
        val vertical = movePointerAxis(y, dy, viewport.top, viewport.height, viewHeight.toFloat(),
            insets.top, insets.bottom, carryCursorWithFrame)
        panX += horizontal.pan
        panY += vertical.pan
        return PointerAction.TouchpadMove(horizontal.remote, vertical.remote, horizontal.local, vertical.local)
    }

    fun screenToNormalized(
        x: Float,
        y: Float,
        viewWidth: Int,
        viewHeight: Int,
        frameWidth: Int,
        frameHeight: Int,
        clampAlways: Boolean,
    ): Pair<Float, Float>? {
        val vp = computeViewport(viewWidth, viewHeight, frameWidth, frameHeight) ?: return null
        if (!clampAlways) {
            val outsideX = x < vp.left - edgeMarginPx || x > vp.left + vp.width + edgeMarginPx
            val outsideY = y < vp.top - edgeMarginPx || y > vp.top + vp.height + edgeMarginPx
            if (outsideX || outsideY) return null
        }
        val nx = ((x - vp.left) / vp.width).coerceIn(0f, 1f)
        val ny = ((y - vp.top) / vp.height).coerceIn(0f, 1f)
        return nx to ny
    }

    fun onDown(
        x: Float,
        y: Float,
        nowMs: Long,
        viewWidth: Int,
        viewHeight: Int,
        frameWidth: Int,
        frameHeight: Int,
    ): List<PointerAction> {
        val out = ArrayList<PointerAction>(2)
        if (activePointer || twoFingerActive) out.addAll(onCancel())
        longPressFired = false
        twoFingerActive = false
        twoFingerTapStartedAt = null
        twoFingerIntent = null
        downX = x
        downY = y
        lastX = x
        lastY = y
        downTime = nowMs
        moved = false
        pointerHoldCanceled = false
        dragging = false

        if (mode == TouchMode.DIRECT) {
            val norm = screenToNormalized(x, y, viewWidth, viewHeight, frameWidth, frameHeight, clampAlways = false)
                ?: return out
            activePointer = true
            downNormX = norm.first
            downNormY = norm.second
            lastDirectX = norm.first
            lastDirectY = norm.second
            if (continuousRightClick) {
                rightHolding = true
                moved = true
                out.add(PointerAction.Button(2, true, lastDirectX, lastDirectY))
            } else {
                out.add(PointerAction.Move(lastDirectX, lastDirectY))
            }
        } else {
            if (viewWidth <= 0 || viewHeight <= 0 || frameWidth <= 0 || frameHeight <= 0) return out
            activePointer = true
            if (continuousRightClick) {
                rightHolding = true
                out.add(PointerAction.RelButton(2, true))
            }
        }
        return out
    }

    fun onMove(
        x: Float,
        y: Float,
        viewWidth: Int,
        viewHeight: Int,
        frameWidth: Int,
        frameHeight: Int,
        localCursor: Pair<Float, Float>? = null,
        insets: PointerInsets = PointerInsets(),
    ): List<PointerAction> {
        if (!activePointer || twoFingerActive || longPressFired) return emptyList()
        val out = ArrayList<PointerAction>(2)
        if (mode == TouchMode.DIRECT) {
            if (!moved && !rightHolding && hypot((x - downX).toDouble(), (y - downY).toDouble()) < tapSlopPx) {
                return emptyList()
            }
            val norm = screenToNormalized(x, y, viewWidth, viewHeight, frameWidth, frameHeight, clampAlways = true)
                ?: return emptyList()
            if (!moved && !rightHolding) {
                moved = true
                dragging = true
                out.add(PointerAction.Button(0, true, downNormX, downNormY))
            }
            lastDirectX = norm.first
            lastDirectY = norm.second
            out.add(PointerAction.Move(lastDirectX, lastDirectY))
        } else {
            val rawDx = x - lastX
            val rawDy = y - lastY
            if (rawDx == 0f && rawDy == 0f) return emptyList()
            lastX = x
            lastY = y
            val displacement = max(abs(x - downX), abs(y - downY))
            moved = moved || displacement > pointerTapSlopPx
            pointerHoldCanceled = pointerHoldCanceled || displacement > pointerHoldSlopPx
            val viewport = localCursor?.let { computeViewport(viewWidth, viewHeight, frameWidth, frameHeight) }
            if (localCursor != null && viewport != null) {
                remX = 0.0
                remY = 0.0
                val move = moveLocalPointer(localCursor.first, localCursor.second,
                    rawDx * touchpadSensitivity, rawDy * touchpadSensitivity, viewport,
                    // While a button is held, keep the cursor at the visible edge and
                    // send its position in the newly panned frame on the same sample.
                    viewWidth, viewHeight, carryCursorWithFrame = !dragging && !rightHolding, insets = insets)
                if (move.x != localCursor.first || move.y != localCursor.second ||
                    move.localX != localCursor.first || move.localY != localCursor.second) {
                    out.add(move)
                }
                return out
            }
            val (desktopWidth, desktopHeight) = touchpadDisplaySize ?: (viewWidth to viewHeight)
            val (fittedWidth, fittedHeight) = computeFittedSize(viewWidth, viewHeight, desktopWidth, desktopHeight)
                ?: return emptyList()
            val gain = touchpadSensitivity.toDouble()
            remX += rawDx * desktopWidth.toDouble() / (fittedWidth * zoom) * gain
            remY += rawDy * desktopHeight.toDouble() / (fittedHeight * zoom) * gain
            val dx = remX.roundToInt()
            val dy = remY.roundToInt()
            remX -= dx
            remY -= dy
            if (dx != 0 || dy != 0) out.add(PointerAction.RelMove(dx, dy))
        }
        return out
    }

    fun onLongPress(nowMs: Long): List<PointerAction> {
        if (!activePointer || moved || dragging || rightHolding || twoFingerActive || longPressFired) return emptyList()
        if (nowMs - downTime < longPressDelayMs) return emptyList()
        if (mode == TouchMode.TOUCHPAD) {
            if (pointerHoldCanceled) return emptyList()
            dragging = true
            return listOf(PointerAction.RelButton(0, true))
        }
        longPressFired = true
        return rightClickAtCursor()
    }

    fun onUp(nowMs: Long): List<PointerAction> {
        if (twoFingerActive) return emptyList()
        if (!activePointer) return emptyList()
        activePointer = false
        if (longPressFired) {
            longPressFired = false
            return emptyList()
        }
        if (rightHolding) {
            rightHolding = false
            return if (mode == TouchMode.TOUCHPAD) {
                listOf(PointerAction.RelButton(2, false))
            } else {
                listOf(PointerAction.Button(2, false, lastDirectX, lastDirectY))
            }
        }
        if (dragging) {
            dragging = false
            return if (mode == TouchMode.TOUCHPAD) {
                listOf(PointerAction.RelButton(0, false))
            } else {
                listOf(PointerAction.Button(0, false, lastDirectX, lastDirectY))
            }
        }
        if (!moved) {
            return if (mode == TouchMode.TOUCHPAD) {
                if (nowMs - downTime !in 0L until longPressDelayMs) return emptyList()
                listOf(
                    PointerAction.RelButton(0, true),
                    PointerAction.RelButton(0, false),
                )
            } else {
                lastDirectX = downNormX
                lastDirectY = downNormY
                listOf(
                    PointerAction.Button(0, true, downNormX, downNormY),
                    PointerAction.Button(0, false, downNormX, downNormY),
                )
            }
        }
        return emptyList()
    }

    fun onNativeTouch(
        actionMasked: Int,
        actionIndex: Int,
        pointers: List<Triple<Int, Float, Float>>,
        viewWidth: Int,
        viewHeight: Int,
        frameWidth: Int,
        frameHeight: Int,
    ): List<PointerAction> {
        if (mode != TouchMode.NATIVE_TOUCH) return emptyList()
        if (actionMasked == 3) { // MotionEvent.ACTION_CANCEL
            return cancelNativeTouches()
        }
        val contacts = ArrayList<TouchContact>(pointers.size.coerceAtMost(10))
        val targetPointerId = pointers.getOrNull(actionIndex)?.first
        for ((pointerId, sx, sy) in pointers) {
            val isActionTarget = pointerId == targetPointerId
            val isDown = (actionMasked == 0 || actionMasked == 5) && isActionTarget
            val isUp = (actionMasked == 1 || actionMasked == 6) && isActionTarget
            val slot = nativeSlotByPointer[pointerId] ?: if (!isUp) allocateNativeSlot(pointerId) else null
            if (slot == null) continue
            val norm = screenToNormalized(sx, sy, viewWidth, viewHeight, frameWidth, frameHeight, clampAlways = !isDown)
                ?: if (isUp) activeNativeTouches[slot] else null
            if (norm == null) {
                if (isDown) nativeSlotByPointer.remove(pointerId)
                continue
            }
            val wasActive = activeNativeTouches.containsKey(slot)
            val phase = when {
                isUp -> {
                    nativeSlotByPointer.remove(pointerId)
                    activeNativeTouches.remove(slot)
                    if (!wasActive) continue
                    "up"
                }
                isDown && !wasActive -> {
                    activeNativeTouches[slot] = norm
                    "down"
                }
                else -> {
                    activeNativeTouches[slot] = norm
                    if (wasActive) "move" else "down"
                }
            }
            contacts.add(TouchContact(slot, phase, norm.first, norm.second))
        }
        if (actionMasked == 1 && activeNativeTouches.isNotEmpty()) {
            for ((slot, pos) in activeNativeTouches) {
                contacts.add(TouchContact(slot, "cancel", pos.first, pos.second))
            }
            activeNativeTouches.clear()
            nativeSlotByPointer.clear()
        }
        return if (contacts.isEmpty()) emptyList() else listOf(PointerAction.Touch(contacts))
    }

    private fun allocateNativeSlot(pointerId: Int): Int? {
        val used = nativeSlotByPointer.values.toSet()
        for (slot in 0 until 10) {
            if (slot !in used) {
                nativeSlotByPointer[pointerId] = slot
                return slot
            }
        }
        return null
    }

    private fun cancelNativeTouches(): List<PointerAction> {
        if (activeNativeTouches.isEmpty()) {
            nativeSlotByPointer.clear()
            return emptyList()
        }
        val contacts = activeNativeTouches.entries.map { (slot, pos) ->
            TouchContact(slot, "cancel", pos.first, pos.second)
        }
        activeNativeTouches.clear()
        nativeSlotByPointer.clear()
        return listOf(PointerAction.Touch(contacts))
    }

    fun onCancel(): List<PointerAction> {
        val out = ArrayList<PointerAction>(2)
        val released = when {
            rightHolding -> if (mode == TouchMode.TOUCHPAD) PointerAction.RelButton(2, false)
            else PointerAction.Button(2, false, lastDirectX, lastDirectY)
            dragging -> if (mode == TouchMode.TOUCHPAD) PointerAction.RelButton(0, false)
            else PointerAction.Button(0, false, lastDirectX, lastDirectY)
            else -> null
        }
        if (released != null) out.add(released)
        out.addAll(cancelNativeTouches())
        activePointer = false
        dragging = false
        rightHolding = false
        moved = false
        pointerHoldCanceled = false
        twoFingerActive = false
        twoFingerTapStartedAt = null
        twoFingerIntent = null
        longPressFired = false
        remX = 0.0
        remY = 0.0
        return out
    }

    fun onSecondPointerDown(x1: Float, y1: Float, x2: Float, y2: Float, nowMs: Long, screenEdgePx: Int = 0): List<PointerAction> {
        twoFingerTapStartedAt = nowMs.takeUnless {
            moved || dragging || rightHolding || longPressFired || (mode == TouchMode.TOUCHPAD && pointerHoldCanceled)
        }
        val out = ArrayList<PointerAction>(1)
        if (rightHolding) {
            rightHolding = false
            out.add(
                if (mode == TouchMode.TOUCHPAD) PointerAction.RelButton(2, false)
                else PointerAction.Button(2, false, lastDirectX, lastDirectY)
            )
        } else if (dragging) {
            dragging = false
            out.add(
                if (mode == TouchMode.TOUCHPAD) PointerAction.RelButton(0, false)
                else PointerAction.Button(0, false, lastDirectX, lastDirectY)
            )
        }
        activePointer = false
        twoFingerActive = true
        twoFingerMoveStartedAt = null
        twoFingerScreenEdgePx = screenEdgePx
        requestedPinchZoom = zoom
        twoFingerIntent = null
        longPressFired = false
        lastTwoX1 = x1
        lastTwoY1 = y1
        lastTwoX2 = x2
        lastTwoY2 = y2
        lastTwoDist = hypot((x2 - x1).toDouble(), (y2 - y1).toDouble()).toFloat().coerceAtLeast(1f)
        return out
    }

    fun onTwoFingerMove(
        x1: Float,
        y1: Float,
        x2: Float,
        y2: Float,
        viewWidth: Int,
        viewHeight: Int,
        frameWidth: Int,
        frameHeight: Int,
        nowMs: Long,
        allowRemoteScroll: Boolean = true,
    ): List<PointerAction> {
        if (!twoFingerActive) return emptyList()
        val dx1 = x1 - lastTwoX1
        val dy1 = y1 - lastTwoY1
        val dx2 = x2 - lastTwoX2
        val dy2 = y2 - lastTwoY2
        val dx = (dx1 + dx2) / 2f
        val dy = (dy1 + dy2) / 2f
        val dist = hypot((x2 - x1).toDouble(), (y2 - y1).toDouble()).toFloat().coerceAtLeast(1f)
        val scaleRatio = dist / lastTwoDist
        val intent = twoFingerIntent ?: run {
            // UU 4.49 P.h.h filters initial jitter and a staggered start
            // before using a 60-degree boundary between the two motion vectors.
            val first = hypot(dx1.toDouble(), dy1.toDouble())
            val second = hypot(dx2.toDouble(), dy2.toDouble())
            val shorterMove = min(first, second)
            val longerMove = max(first, second)
            val tapSlop = if (mode == TouchMode.TOUCHPAD) pointerHoldSlopPx else tapSlopPx
            if (longerMove > tapSlop) twoFingerTapStartedAt = null
            val started = twoFingerMoveStartedAt ?: nowMs.also { twoFingerMoveStartedAt = it }
            val elapsed = nowMs - started
            if (longerMove < pointerTapSlopPx && elapsed < 50) return emptyList()
            val smallMovePx = (2 * density).roundToInt()
            val singleFingerMovePx = (8 * density).roundToInt()
            val screenEdge = twoFingerScreenEdgePx.takeIf { it > 0 } ?: min(viewWidth, viewHeight)
            if (shorterMove < smallMovePx && longerMove < screenEdge / 5f && elapsed < 500) return emptyList()
            val parallel = (dx1 * dx2 + dy1 * dy2) >= first * second * 0.5
            when {
                shorterMove >= smallMovePx && parallel ->
                    if (allowRemoteScroll) TwoFingerIntent.WHEEL else TwoFingerIntent.PAN
                shorterMove >= smallMovePx || longerMove >= singleFingerMovePx -> TwoFingerIntent.PINCH
                else -> return emptyList()
            }
        }
        twoFingerIntent = intent
        twoFingerTapStartedAt = null
        lastTwoX1 = x1
        lastTwoY1 = y1
        lastTwoX2 = x2
        lastTwoY2 = y2
        lastTwoDist = dist

        when (intent) {
            TwoFingerIntent.PINCH -> {
                // Keep the content beneath the pinch focus at the same screen position.
                requestedPinchZoom *= scaleRatio
                val nextZoom = requestedPinchZoom.coerceIn(pinchZoomLimits)
                if (nextZoom == zoom) return emptyList()
                val appliedScale = nextZoom / zoom
                val focusX = (x1 + x2) / 2f - viewWidth / 2f
                val focusY = (y1 + y2) / 2f - viewHeight / 2f - keyboardShiftY
                panX = (panX - focusX) * appliedScale + focusX
                panY = (panY - focusY) * appliedScale + focusY
                zoom = nextZoom
            }
            TwoFingerIntent.PAN -> {
                panX += dx
                panY += dy
            }
            TwoFingerIntent.WHEEL -> {
                if (mode != TouchMode.TOUCHPAD) return listOf(PointerAction.Wheel(-dx * 2.2f, -dy * 2.2f))
                // UU 4.49.0 Wa.l / Ta.j use the finger with the larger displacement.
                val first = dx1 * dx1 + dy1 * dy1 > dx2 * dx2 + dy2 * dy2
                val scrollX = if (first) dx1 else dx2
                val scrollY = if (first) dy1 else dy2
                if (scrollX == 0f && scrollY == 0f) return emptyList()
                val wheel = if (abs(scrollX) <= abs(scrollY)) PointerAction.Wheel(0f, pointerScrollDelta(scrollY))
                else PointerAction.Wheel(pointerScrollDelta(scrollX), 0f)
                return listOf(wheel)
            }
        }
        computeViewport(viewWidth, viewHeight, frameWidth, frameHeight)
        return emptyList()
    }

    private fun pointerScrollDelta(delta: Float): Float {
        val magnitude = abs(delta)
        val gain = when {
            magnitude < 20f -> 1f
            magnitude < 40f -> 2f
            else -> 4f
        }
        // Keep the result within the Windows input channel's per-event wheel limit.
        val amount = ceil(magnitude * gain).coerceAtMost(480f)
        return if (delta > 0f) -amount else amount
    }

    fun onTwoFingerUp(nowMs: Long): List<PointerAction> {
        if (!twoFingerActive) return emptyList()
        val wasTap = twoFingerTapStartedAt?.let { nowMs - it in 0L until 300L } == true
        if (twoFingerIntent == TwoFingerIntent.PINCH && requestedPinchZoom !in pinchZoomLimits) resetZoom()
        twoFingerActive = false
        twoFingerTapStartedAt = null
        twoFingerIntent = null
        return if (wasTap) rightClickAtCursor() else emptyList()
    }

    fun rightClickAtCursor(): List<PointerAction> = if (mode == TouchMode.TOUCHPAD) {
        listOf(
            PointerAction.RelButton(2, true),
            PointerAction.RelButton(2, false),
        )
    } else {
        listOf(
            PointerAction.Button(2, true, lastDirectX, lastDirectY),
            PointerAction.Button(2, false, lastDirectX, lastDirectY),
        )
    }

    private companion object {
        val pinchZoomLimits = 0.8f..6f
    }
}
