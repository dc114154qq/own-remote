package app.ownremote.client

import android.content.Context
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.StateListDrawable
import android.view.Choreographer
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.roundToInt

internal class VirtualTouchpadView(
    context: Context,
    private val move: (Float, Float) -> Boolean,
    private val button: (Int, Boolean) -> Boolean,
    private val scroll: (Float, Float) -> Unit,
    private val finishMotion: () -> Unit,
    private val close: () -> Unit,
) : LinearLayout(context) {
    private val density = resources.displayMetrics.density
    private val velocity = TouchpadVelocityHistory()
    private val buttons = mutableSetOf<Int>()
    private val buttonViews = mutableListOf<PadButton>()
    private var parentWidth = 0
    private var parentHeight = 0
    private var placed = false
    private var moveGesture = false
    private var multiTouch = false
    private var previous = TouchpadVector(0f, 0f)
    private var down = previous
    private var downAt = 0L
    private var displacement = 0f
    private var decay: TouchpadDecay? = null
    private var decayStart = 0L
    private lateinit var guideOverlay: LinearLayout
    private var guideDismissed: (() -> Unit)? = null
    var followFinger = false

    private val animation = object : Choreographer.FrameCallback {
        override fun doFrame(frameTimeNanos: Long) {
            val delta = decay?.advance((frameTimeNanos - decayStart).coerceAtLeast(0) / 1_000_000_000.0)
            if (delta != null && isShown && move(delta.x, delta.y)) {
                Choreographer.getInstance().postFrameCallback(this)
            } else {
                decay = null
                finishMotion()
            }
        }
    }

    init {
        orientation = VERTICAL
        isClickable = true
        isMotionEventSplittingEnabled = true
        background = GradientDrawable().apply {
            setColor(Color.argb(222, 37, 41, 48))
            cornerRadius = dp(12).toFloat()
            setStroke(dp(1), Color.argb(150, 136, 146, 161))
        }
        clipToOutline = true

        val header = LinearLayout(context).apply { gravity = Gravity.CENTER_VERTICAL }
        val handle = FrameLayout(context).apply {
            contentDescription = "拖动虚拟触控板"
            setOnTouchListener(panelDrag())
            addView(View(context).apply {
                background = GradientDrawable().apply {
                    setColor(Color.argb(170, 169, 180, 197))
                    cornerRadius = dp(3).toFloat()
                }
            }, FrameLayout.LayoutParams(dp(62), dp(4), Gravity.CENTER))
        }
        header.addView(handle, LayoutParams(0, -1, 1f))
        header.addView(label("×").apply {
            contentDescription = "关闭虚拟触控板"
            textSize = 23f
            setOnClickListener { close() }
        }, LayoutParams(dp(44), -1))
        addView(header, LayoutParams(-1, dp(36)))

        val surfaceHost = FrameLayout(context)
        val surface = View(context).apply {
            contentDescription = "触控区"
            setOnClickListener { click(0) }
            setOnTouchListener { view, event -> surfaceTouch(view, event) }
        }
        surfaceHost.addView(surface, FrameLayout.LayoutParams(-1, -1))
        guideOverlay = LinearLayout(context).apply {
            orientation = VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.argb(215, 22, 27, 35))
            setPadding(dp(12), dp(8), dp(12), dp(8))
            isClickable = true
            visibility = GONE
            addView(label("单指移动/轻点左键 · 双指滚动\n左/右键按住拖动 · 中键按住滚动").apply {
                textSize = 12f
                setTextColor(Color.rgb(222, 232, 245))
            })
            addView(label("知道了").apply {
                textSize = 12f
                setTextColor(Color.WHITE)
                background = GradientDrawable().apply {
                    setColor(Color.argb(220, 56, 102, 168))
                    cornerRadius = dp(6).toFloat()
                }
                setPadding(dp(14), dp(4), dp(14), dp(4))
                setOnClickListener { dismissGuide() }
            }, LayoutParams(-2, -2).apply { topMargin = dp(8) })
            setOnClickListener { dismissGuide() }
        }
        surfaceHost.addView(guideOverlay, FrameLayout.LayoutParams(-1, -1))
        addView(surfaceHost, LayoutParams(-1, 0, 1f))
        val row = LinearLayout(context)
        listOf("左键", "中键", "右键").forEachIndexed { index, title ->
            val control = PadButton(index, label(title))
            buttonViews.add(control)
            row.addView(control.view, LayoutParams(0, -1, 1f).apply {
                if (index > 0) leftMargin = dp(1)
            })
        }
        addView(row, LayoutParams(-1, dp(46)))
    }

    fun fitInside(width: Int, height: Int) {
        if (width <= 0 || height <= 0) return
        parentWidth = width
        parentHeight = height
        val size = minOf(dp(304), (width - dp(16)).coerceAtLeast(1))
        val panelHeight = minOf((size * 0.72f).roundToInt(), (height - dp(16)).coerceAtLeast(1))
        val lp = layoutParams
        if (lp.width != size || lp.height != panelHeight) {
            lp.width = size
            lp.height = panelHeight
            layoutParams = lp
        }
        if (!placed) {
            placed = true
            translationX = (width - size) / 2f
            translationY = (height - panelHeight - dp(20)).toFloat()
        }
        place(translationX, translationY)
    }

    fun showFirstRunGuide(onDismiss: () -> Unit) {
        guideDismissed = onDismiss
        guideOverlay.visibility = VISIBLE
    }

    fun dismissGuide() {
        if (!::guideOverlay.isInitialized || guideOverlay.visibility != VISIBLE) return
        guideOverlay.visibility = GONE
        val callback = guideDismissed
        guideDismissed = null
        callback?.invoke()
    }

    fun reset() {
        stopDecay()
        moveGesture = false
        velocity.reset()
        buttonViews.forEach { it.reset() }
        for (held in buttons.toList()) setButton(held, false)
        finishMotion()
    }

    fun cancelInertia() = stopDecay()

    override fun onDetachedFromWindow() {
        reset()
        super.onDetachedFromWindow()
    }

    private fun surfaceTouch(view: View, event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                stopDecay()
                view.requestUnbufferedDispatch(event)
                moveGesture = true
                multiTouch = false
                downAt = event.eventTime
                displacement = 0f
                beginMove(event.eventTime, TouchpadVector(event.x, event.y))
            }
            MotionEvent.ACTION_POINTER_DOWN -> if (moveGesture) {
                multiTouch = true
                previous = centroid(event, event.historySize)
                velocity.reset()
            }
            MotionEvent.ACTION_MOVE -> if (moveGesture) {
                for (index in 0..event.historySize) {
                    val now = centroid(event, index)
                    val dx = now.x - previous.x
                    val dy = now.y - previous.y
                    if (event.pointerCount > 1) sendScroll(dx, dy, middle = false)
                    else {
                        val time = if (index == event.historySize) event.eventTime else event.getHistoricalEventTime(index)
                        velocity.record(time, now.x, now.y)
                        displacement = max(displacement, max(abs(now.x - down.x), abs(now.y - down.y)))
                        if (dx != 0f || dy != 0f) move(dx, dy)
                    }
                    previous = now
                }
            }
            MotionEvent.ACTION_POINTER_UP -> if (moveGesture) {
                beginMove(event.eventTime, centroid(event, event.historySize, event.actionIndex))
            }
            MotionEvent.ACTION_UP -> if (moveGesture) {
                moveGesture = false
                velocity.record(event.eventTime, event.x, event.y)
                val offset = TouchpadVector(event.x - down.x, event.y - down.y)
                val wasTap = !multiTouch && max(displacement, max(abs(offset.x), abs(offset.y))) <= 8f * density &&
                    event.eventTime - downAt in 0L until 300L
                finishMotion()
                if (wasTap) view.performClick()
                else if (buttons.isEmpty()) velocity.fling(offset, density)?.let(::startDecay)
                velocity.reset()
            }
            MotionEvent.ACTION_CANCEL -> {
                moveGesture = false
                velocity.reset()
                stopDecay()
                finishMotion()
            }
        }
        return true
    }

    private fun beginMove(time: Long, point: TouchpadVector) {
        previous = point
        down = point
        velocity.reset()
        velocity.record(time, point.x, point.y)
    }

    private fun centroid(event: MotionEvent, sample: Int, skip: Int = -1): TouchpadVector {
        var x = 0f
        var y = 0f
        for (index in 0 until event.pointerCount) {
            if (index == skip) continue
            x += if (sample == event.historySize) event.getX(index) else event.getHistoricalX(index, sample)
            y += if (sample == event.historySize) event.getY(index) else event.getHistoricalY(index, sample)
        }
        val count = event.pointerCount - if (skip >= 0) 1 else 0
        return TouchpadVector(x / count, y / count)
    }

    private fun sendScroll(dx: Float, dy: Float, middle: Boolean) {
        val wheel = touchpadWheel(dx, dy, followFinger, middle)
        if (wheel.x != 0f || wheel.y != 0f) scroll(wheel.x, wheel.y)
    }

    private fun setButton(index: Int, down: Boolean): Boolean {
        if (down) {
            if (index in buttons || !button(index, true)) return false
            buttons.add(index)
        } else {
            if (!buttons.remove(index)) return false
            return button(index, false)
        }
        return true
    }

    private fun click(index: Int) {
        stopDecay()
        if (setButton(index, true)) setButton(index, false)
    }

    private fun startDecay(speed: TouchpadVector) {
        decayStart = System.nanoTime()
        decay = TouchpadDecay(speed)
        Choreographer.getInstance().postFrameCallback(animation)
    }

    private fun stopDecay() {
        if (decay == null) return
        Choreographer.getInstance().removeFrameCallback(animation)
        decay = null
        finishMotion()
    }

    private inner class PadButton(private val index: Int, val view: TextView) {
        private var pointer = -1
        private var x = 0f
        private var y = 0f
        private var moved = false

        init {
            view.background = StateListDrawable().apply {
                addState(intArrayOf(android.R.attr.state_pressed), ColorDrawable(Color.argb(210, 49, 66, 85)))
                addState(intArrayOf(), ColorDrawable(Color.argb(160, 14, 17, 23)))
            }
            view.setOnClickListener { click(index) }
            view.setOnTouchListener { _, event -> touch(event) }
        }

        private fun touch(event: MotionEvent): Boolean {
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    stopDecay()
                    view.requestUnbufferedDispatch(event)
                    pointer = event.getPointerId(0)
                    x = event.x
                    y = event.y
                    moved = false
                    view.isPressed = true
                    if (index != 1) setButton(index, true)
                }
                MotionEvent.ACTION_MOVE -> {
                    val at = event.findPointerIndex(pointer)
                    if (at >= 0) {
                        val dx = event.getX(at) - x
                        val dy = event.getY(at) - y
                        if (dx != 0f || dy != 0f) {
                            moved = true
                            if (index == 1) sendScroll(dx, dy, middle = true)
                            else if (index in buttons) move(dx, dy)
                        }
                        x = event.getX(at)
                        y = event.getY(at)
                    }
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_POINTER_UP -> if (event.getPointerId(event.actionIndex) == pointer) {
                    val middleTap = index == 1 && !moved
                    reset()
                    if (middleTap) view.performClick()
                }
                MotionEvent.ACTION_CANCEL -> reset()
            }
            return true
        }

        fun reset() {
            pointer = -1
            view.isPressed = false
            if (index != 1) setButton(index, false)
        }
    }

    private fun panelDrag(): OnTouchListener = object : OnTouchListener {
        private var lastX = 0f
        private var lastY = 0f

        override fun onTouch(view: View, event: MotionEvent): Boolean {
            if (event.actionMasked == MotionEvent.ACTION_DOWN) stopDecay()
            if (event.actionMasked == MotionEvent.ACTION_MOVE) {
                place(translationX + event.rawX - lastX, translationY + event.rawY - lastY)
            }
            lastX = event.rawX
            lastY = event.rawY
            return true
        }
    }

    private fun place(x: Float, y: Float) {
        translationX = x.coerceIn(0f, (parentWidth - layoutParams.width).coerceAtLeast(0).toFloat())
        translationY = y.coerceIn(0f, (parentHeight - layoutParams.height).coerceAtLeast(0).toFloat())
    }

    private fun label(text: String) = TextView(context).apply {
        this.text = text
        textSize = 14f
        setTextColor(Color.WHITE)
        gravity = Gravity.CENTER
    }

    private fun dp(value: Int) = (value * density).roundToInt()
}
