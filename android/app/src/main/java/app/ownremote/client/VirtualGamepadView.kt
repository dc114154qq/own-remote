package app.ownremote.client

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.view.MotionEvent
import android.view.View
import kotlin.math.hypot
import kotlin.math.min
import kotlin.math.roundToInt

internal class VirtualGamepadView(
    context: Context,
    private val inputReady: () -> Boolean,
    private val onStateChanged: (GamepadState) -> Unit,
) : View(context) {
    private data class PadButton(val label: String, val mask: Int, val rect: RectF = RectF(), val isTrigger: Int = 0)
    private data class Stick(val cx: Float, val cy: Float, val radius: Float, var dx: Float = 0f, var dy: Float = 0f, var pointerId: Int = -1)

    private val density = resources.displayMetrics.density
    private val activeButtons = HashMap<Int, PadButton>()
    private var leftStick = Stick(0f, 0f, 1f)
    private var rightStick = Stick(0f, 0f, 1f)
    private var lastState = GamepadState.NEUTRAL

    private val buttons = listOf(
        PadButton("LT", 0, isTrigger = 1),
        PadButton("LB", XInputButton.LEFT_SHOULDER),
        PadButton("RT", 0, isTrigger = 2),
        PadButton("RB", XInputButton.RIGHT_SHOULDER),
        PadButton("▲", XInputButton.DPAD_UP),
        PadButton("▼", XInputButton.DPAD_DOWN),
        PadButton("◀", XInputButton.DPAD_LEFT),
        PadButton("▶", XInputButton.DPAD_RIGHT),
        PadButton("A", XInputButton.A),
        PadButton("B", XInputButton.B),
        PadButton("X", XInputButton.X),
        PadButton("Y", XInputButton.Y),
        PadButton("Back", XInputButton.BACK),
        PadButton("Start", XInputButton.START),
        PadButton("L3", XInputButton.LEFT_THUMB),
        PadButton("R3", XInputButton.RIGHT_THUMB),
    )

    private val fillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL; color = Color.argb(128, 22, 34, 54) }
    private val activeFillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL; color = Color.argb(200, 62, 126, 212) }
    private val strokePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeWidth = 1.6f * density; color = Color.argb(175, 148, 184, 232) }
    private val puckPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL; color = Color.argb(215, 198, 224, 255) }
    private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.WHITE
        textAlign = Paint.Align.CENTER
        textSize = 13f * density
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        if (w <= 0 || h <= 0) return
        val unit = min(w, h).toFloat()
        val stickRadius = unit * 0.17f
        leftStick = Stick(w * 0.16f, h * 0.72f, stickRadius)
        rightStick = Stick(w * 0.72f, h * 0.78f, stickRadius * 0.92f)

        val bw = unit * 0.13f
        val bh = unit * 0.105f
        val small = unit * 0.115f
        // Shoulders & Triggers
        buttons[0].rect.set(w * 0.04f, h * 0.14f, w * 0.04f + bw * 1.15f, h * 0.14f + bh) // LT
        buttons[1].rect.set(w * 0.04f, h * 0.27f, w * 0.04f + bw * 1.15f, h * 0.27f + bh) // LB
        buttons[2].rect.set(w * 0.96f - bw * 1.15f, h * 0.14f, w * 0.96f, h * 0.14f + bh) // RT
        buttons[3].rect.set(w * 0.96f - bw * 1.15f, h * 0.27f, w * 0.96f, h * 0.27f + bh) // RB

        // D-Pad (top-left of left stick)
        val dcx = w * 0.31f
        val dcy = h * 0.78f
        val step = small * 0.95f
        setCenter(buttons[4].rect, dcx, dcy - step, small, small) // Up
        setCenter(buttons[5].rect, dcx, dcy + step, small, small) // Down
        setCenter(buttons[6].rect, dcx - step, dcy, small, small) // Left
        setCenter(buttons[7].rect, dcx + step, dcy, small, small) // Right

        // ABXY diamond
        val fcx = w * 0.87f
        val fcy = h * 0.62f
        val fstep = small * 1.05f
        setCenter(buttons[8].rect, fcx, fcy + fstep, small, small)  // A
        setCenter(buttons[9].rect, fcx + fstep, fcy, small, small)  // B
        setCenter(buttons[10].rect, fcx - fstep, fcy, small, small) // X
        setCenter(buttons[11].rect, fcx, fcy - fstep, small, small) // Y

        // Back / Start / L3 / R3
        setCenter(buttons[12].rect, w * 0.44f, h * 0.88f, bw, bh * 0.85f)
        setCenter(buttons[13].rect, w * 0.56f, h * 0.88f, bw, bh * 0.85f)
        setCenter(buttons[14].rect, w * 0.16f, h * 0.44f, small * 0.95f, bh * 0.85f)
        setCenter(buttons[15].rect, w * 0.72f, h * 0.50f, small * 0.95f, bh * 0.85f)
    }

    private fun setCenter(rect: RectF, cx: Float, cy: Float, w: Float, h: Float) {
        rect.set(cx - w / 2f, cy - h / 2f, cx + w / 2f, cy + h / 2f)
    }

    fun releaseAll() {
        activeButtons.clear()
        leftStick.pointerId = -1; leftStick.dx = 0f; leftStick.dy = 0f
        rightStick.pointerId = -1; rightStick.dx = 0f; rightStick.dy = 0f
        if (lastState != GamepadState.NEUTRAL) {
            lastState = GamepadState.NEUTRAL
            onStateChanged(GamepadState.NEUTRAL)
        }
        invalidate()
    }

    override fun onDraw(canvas: Canvas) {
        drawStick(canvas, leftStick, "LS")
        drawStick(canvas, rightStick, "RS")
        val pressedSet = activeButtons.values.toSet()
        val fontOffset = (textPaint.descent() + textPaint.ascent()) / 2f
        for (btn in buttons) {
            val pressed = btn in pressedSet
            val r = min(btn.rect.width(), btn.rect.height()) * 0.35f
            canvas.drawRoundRect(btn.rect, r, r, if (pressed) activeFillPaint else fillPaint)
            canvas.drawRoundRect(btn.rect, r, r, strokePaint)
            canvas.drawText(btn.label, btn.rect.centerX(), btn.rect.centerY() - fontOffset, textPaint)
        }
    }

    private fun drawStick(canvas: Canvas, stick: Stick, label: String) {
        canvas.drawCircle(stick.cx, stick.cy, stick.radius, fillPaint)
        canvas.drawCircle(stick.cx, stick.cy, stick.radius, strokePaint)
        val px = stick.cx + stick.dx * stick.radius * 0.65f
        val py = stick.cy + stick.dy * stick.radius * 0.65f
        canvas.drawCircle(px, py, stick.radius * 0.34f, puckPaint)
        if (stick.pointerId == -1) {
            val fontOffset = (textPaint.descent() + textPaint.ascent()) / 2f
            canvas.drawText(label, stick.cx, stick.cy - fontOffset, textPaint)
        }
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (!inputReady()) return false
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN, MotionEvent.ACTION_POINTER_DOWN -> {
                val idx = event.actionIndex
                val pid = event.getPointerId(idx)
                val x = event.getX(idx)
                val y = event.getY(idx)
                if (leftStick.pointerId == -1 && hypot(x - leftStick.cx, y - leftStick.cy) <= leftStick.radius * 1.25f) {
                    leftStick.pointerId = pid
                    updateStick(leftStick, x, y)
                } else if (rightStick.pointerId == -1 && hypot(x - rightStick.cx, y - rightStick.cy) <= rightStick.radius * 1.25f) {
                    rightStick.pointerId = pid
                    updateStick(rightStick, x, y)
                } else {
                    buttons.firstOrNull { it.rect.contains(x, y) }?.let { activeButtons[pid] = it }
                }
            }
            MotionEvent.ACTION_MOVE -> {
                for (i in 0 until event.pointerCount) {
                    val pid = event.getPointerId(i)
                    val x = event.getX(i)
                    val y = event.getY(i)
                    when (pid) {
                        leftStick.pointerId -> updateStick(leftStick, x, y)
                        rightStick.pointerId -> updateStick(rightStick, x, y)
                    }
                }
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_POINTER_UP -> {
                val pid = event.getPointerId(event.actionIndex)
                if (pid == leftStick.pointerId) { leftStick.pointerId = -1; leftStick.dx = 0f; leftStick.dy = 0f }
                if (pid == rightStick.pointerId) { rightStick.pointerId = -1; rightStick.dx = 0f; rightStick.dy = 0f }
                activeButtons.remove(pid)
            }
            MotionEvent.ACTION_CANCEL -> {
                releaseAll()
                return true
            }
        }
        emitState()
        invalidate()
        return true
    }

    private fun updateStick(stick: Stick, x: Float, y: Float) {
        var dx = (x - stick.cx) / stick.radius
        var dy = (y - stick.cy) / stick.radius
        val mag = hypot(dx, dy)
        if (mag > 1f) { dx /= mag; dy /= mag }
        if (mag < 0.08f) { dx = 0f; dy = 0f }
        stick.dx = dx
        stick.dy = dy
    }

    private fun emitState() {
        var mask = 0
        var lt = 0
        var rt = 0
        for (btn in activeButtons.values) {
            mask = mask or btn.mask
            if (btn.isTrigger == 1) lt = 255
            if (btn.isTrigger == 2) rt = 255
        }
        val next = GamepadState(
            buttons = mask,
            leftTrigger = lt,
            rightTrigger = rt,
            thumbLX = (leftStick.dx * 32767f).roundToInt().coerceIn(-32768, 32767),
            thumbLY = (-leftStick.dy * 32767f).roundToInt().coerceIn(-32768, 32767),
            thumbRX = (rightStick.dx * 32767f).roundToInt().coerceIn(-32768, 32767),
            thumbRY = (-rightStick.dy * 32767f).roundToInt().coerceIn(-32768, 32767),
        )
        if (next != lastState) {
            lastState = next
            onStateChanged(next)
        }
    }
}
