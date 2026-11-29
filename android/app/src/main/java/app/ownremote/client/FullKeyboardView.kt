package app.ownremote.client

import android.content.Context
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.text.TextUtils
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import kotlin.math.roundToInt

internal class FullKeyboardView(
    context: Context,
    private val sendKey: (code: String, down: Boolean) -> Boolean,
    private val sendCombo: (codes: List<String>) -> Boolean,
    private val onClose: () -> Unit,
    private val embedded: Boolean = false,
) : LinearLayout(context) {
    private val density = resources.displayMetrics.density
    private var currentPage = FullKeyboardPage.MAIN
    private var translucent = false
    private val latchedModifiers = linkedSetOf<String>()
    private val heldKeys = linkedSetOf<String>()
    private val modifierViews = linkedMapOf<String, MutableList<Button>>()
    private val tabButtons = linkedMapOf<FullKeyboardPage, Button>()
    private val keyContainer = LinearLayout(context).apply { orientation = VERTICAL }

    init {
        orientation = VERTICAL
        isClickable = true
        setPadding(dp(2), dp(2), dp(2), dp(4))
        refreshBackground()

        val header = LinearLayout(context).apply {
            orientation = HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(2), 0, dp(2), dp(4))
        }
        for (page in FullKeyboardPage.entries) {
            val tab = smallButton(page.title) { switchPage(page) }
            tabButtons[page] = tab
            header.addView(tab, LayoutParams(0, dp(30), 1f).apply { setMargins(dp(2), 0, dp(2), 0) })
        }
        if (!embedded) {
            val alphaBtn = smallButton("半透明") {
                translucent = !translucent
                refreshBackground()
            }
            val closeBtn = smallButton("收起") {
                releaseAll()
                onClose()
            }
            header.addView(alphaBtn, LayoutParams(-2, dp(30)).apply { setMargins(dp(2), 0, dp(2), 0) })
            header.addView(closeBtn, LayoutParams(-2, dp(30)).apply { setMargins(dp(2), 0, dp(2), 0) })
        }
        addView(header, LayoutParams(-1, -2))
        addView(keyContainer, LayoutParams(-1, -2))
        renderPage()
    }

    fun releaseAll() {
        for (code in heldKeys.toList()) sendKey(code, false)
        heldKeys.clear()
        latchedModifiers.clear()
        refreshModifierHighlights()
    }

    private fun switchPage(page: FullKeyboardPage) {
        if (currentPage == page) return
        for (code in heldKeys.toList()) sendKey(code, false)
        heldKeys.clear()
        currentPage = page
        renderPage()
    }

    private fun refreshBackground() {
        if (embedded) {
            background = null
            return
        }
        val alpha = if (translucent) 155 else 235
        background = GradientDrawable().apply {
            setColor(Color.argb(alpha, 16, 23, 35))
            cornerRadius = dp(10).toFloat()
            setStroke(dp(1), Color.argb(180, 74, 101, 140))
        }
    }

    private fun renderPage() {
        for ((page, btn) in tabButtons) {
            val active = page == currentPage
            btn.background = keyBg(
                fill = if (active) Color.rgb(49, 98, 168) else Color.rgb(33, 46, 68),
                stroke = if (active) Color.rgb(138, 194, 255) else Color.rgb(71, 95, 130),
            )
        }
        modifierViews.clear()
        keyContainer.removeAllViews()
        val rows = FullKeyboardLayout.pages[currentPage].orEmpty()
        for (rowSpecs in rows) {
            val row = LinearLayout(context).apply { orientation = HORIZONTAL }
            for (spec in rowSpecs) {
                val btn = buildKeyButton(spec)
                if (spec.isModifier) {
                    modifierViews.getOrPut(spec.code) { mutableListOf() }.add(btn)
                }
                row.addView(btn, LayoutParams(0, dp(38), spec.weight).apply {
                    setMargins(dp(1), dp(2), dp(1), dp(2))
                })
            }
            keyContainer.addView(row, LayoutParams(-1, -2))
        }
        refreshModifierHighlights()
    }

    private fun buildKeyButton(spec: FullKeySpec): Button = Button(context).apply {
        text = spec.label
        textSize = 11f
        isAllCaps = false
        setTextColor(Color.rgb(240, 246, 255))
        setPadding(dp(2), 0, dp(2), 0)
        minWidth = 0
        minHeight = 0
        minimumWidth = 0
        minimumHeight = 0
        maxLines = 1
        ellipsize = TextUtils.TruncateAt.END
        background = keyBg(Color.rgb(36, 49, 71), Color.rgb(74, 98, 134))
        if (spec.isModifier) {
            setOnClickListener {
                if (!latchedModifiers.add(spec.code)) latchedModifiers.remove(spec.code)
                refreshModifierHighlights()
            }
        } else {
            setOnTouchListener { v, event ->
                when (event.actionMasked) {
                    MotionEvent.ACTION_DOWN -> {
                        v.background = keyBg(Color.rgb(66, 118, 188), Color.WHITE)
                        if (latchedModifiers.isNotEmpty()) {
                            val combo = latchedModifiers.toList() + spec.code
                            latchedModifiers.clear()
                            refreshModifierHighlights()
                            sendCombo(combo)
                        } else if (heldKeys.add(spec.code)) {
                            sendKey(spec.code, true)
                        }
                        true
                    }
                    MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                        v.background = keyBg(Color.rgb(36, 49, 71), Color.rgb(74, 98, 134))
                        if (heldKeys.remove(spec.code)) sendKey(spec.code, false)
                        true
                    }
                    else -> false
                }
            }
        }
    }

    private fun refreshModifierHighlights() {
        for ((code, buttons) in modifierViews) {
            val active = code in latchedModifiers
            val bg = keyBg(
                fill = if (active) Color.rgb(55, 117, 198) else Color.rgb(36, 49, 71),
                stroke = if (active) Color.WHITE else Color.rgb(74, 98, 134),
            )
            for (btn in buttons) btn.background = bg
        }
    }

    private fun smallButton(label: String, action: () -> Unit) = Button(context).apply {
        text = label
        textSize = 11f
        isAllCaps = false
        setTextColor(Color.WHITE)
        setPadding(dp(8), 0, dp(8), 0)
        minWidth = 0
        minHeight = 0
        minimumWidth = 0
        minimumHeight = 0
        maxLines = 1
        background = keyBg(Color.rgb(33, 46, 68), Color.rgb(71, 95, 130))
        setOnClickListener { action() }
    }

    private fun keyBg(fill: Int, stroke: Int) = GradientDrawable().apply {
        setColor(fill)
        cornerRadius = dp(6).toFloat()
        setStroke(dp(1), stroke)
    }

    private fun dp(value: Int) = (value * density).roundToInt()
}
