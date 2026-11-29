package app.ownremote.client

import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Color
import android.graphics.Rect
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.text.Editable
import android.text.InputType
import android.text.TextUtils
import android.text.TextWatcher
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import java.util.UUID
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

internal class GameControlsView(
    context: Context,
    private val inputReady: () -> Boolean,
    private val send: (GameBinding, Boolean) -> Boolean,
    private val save: (List<GameControl>) -> Unit,
    private val cancel: () -> Unit,
    private val notice: (String) -> Unit,
    touchDesktop: View.OnTouchListener,
    mouseDesktop: View.OnGenericMotionListener,
) : FrameLayout(context) {
    var isEditing = false
        private set

    private val density = resources.displayMetrics.density
    private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
    private val held = linkedMapOf<String, Set<GameBinding>>()
    private val viewportInsets = Rect()
    private var controls = emptyList<GameControl>()
    private var defaults = emptyList<GameControl>()
    private var selection: String? = null
    private var dialog: AlertDialog? = null

    private val desktopSurface = View(context).apply {
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO
        setOnTouchListener(touchDesktop)
        setOnGenericMotionListener(mouseDesktop)
    }
    private val controlsLayer = object : ViewGroup(context) {
        init { isMotionEventSplittingEnabled = true }

        override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
            val w = MeasureSpec.getSize(widthMeasureSpec)
            val h = MeasureSpec.getSize(heightMeasureSpec)
            setMeasuredDimension(w, h)
            val area = safeArea(w, h)
            for (index in controls.indices) {
                val bounds = controlBounds(controls[index], area)
                getChildAt(index).measure(
                    MeasureSpec.makeMeasureSpec(bounds.width(), MeasureSpec.EXACTLY),
                    MeasureSpec.makeMeasureSpec(bounds.height(), MeasureSpec.EXACTLY),
                )
            }
        }

        override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
            val area = safeArea(right - left, bottom - top)
            for (index in controls.indices) {
                val bounds = controlBounds(controls[index], area)
                getChildAt(index).layout(bounds.left, bounds.top, bounds.right, bounds.bottom)
            }
        }
    }

    private val smaller = editorButton("缩小") { resizeSelected(1f / 1.15f) }
    private val larger = editorButton("放大") { resizeSelected(1.15f) }
    private val opacityBtn = editorButton("透明度") { cycleOpacitySelected() }
    private val binding = editorButton("绑定") { selectedControl()?.let { chooseBinding(it) } }
    private val add = editorButton("添加") { chooseBinding(null) }
    private val remove = editorButton("删除") { selectedControl()?.let { deleteControl(it) } }
    private val editor = LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(4), dp(4), dp(4), dp(4))
        background = outline(Color.rgb(22, 30, 45), dp(12), Color.rgb(76, 99, 135))
        addView(editorRow(listOf(
            editorButton("保存") { save(controls) },
            editorButton("取消", cancel),
            editorButton("重置") { resetDraft() },
            editorButton("方案") { layoutMenu() },
            editorButton("选择") { chooseControl() },
        )))
        addView(editorRow(listOf(smaller, larger, opacityBtn, binding, add, remove)))
        isClickable = true
        visibility = GONE
    }

    init {
        isMotionEventSplittingEnabled = true
        addView(desktopSurface, LayoutParams(-1, -1))
        addView(controlsLayer, LayoutParams(-1, -1))
        addView(editor, LayoutParams(-1, -2, Gravity.TOP or Gravity.CENTER_HORIZONTAL))
        setOnApplyWindowInsetsListener { _, insets ->
            val next = Rect()
            if (Build.VERSION.SDK_INT >= 28) {
                insets.displayCutout?.let { cutout ->
                    next.set(cutout.safeInsetLeft, cutout.safeInsetTop, cutout.safeInsetRight, cutout.safeInsetBottom)
                }
            }
            if (Build.VERSION.SDK_INT >= 29) {
                @Suppress("DEPRECATION")
                val gestures = insets.mandatorySystemGestureInsets
                next.set(max(next.left, gestures.left), max(next.top, gestures.top), max(next.right, gestures.right),
                    max(next.bottom, gestures.bottom))
            }
            if (next != viewportInsets) {
                viewportInsets.set(next)
                controlsLayer.requestLayout()
                placeEditor()
            }
            insets
        }
        setOnTouchListener { _, _ -> isEditing }
        setOnGenericMotionListener { _, _ -> isEditing }
    }

    fun showLayout(layout: List<GameControl>, original: List<GameControl>, edit: Boolean) {
        releaseHeldInputs()
        dialog?.dismiss()
        controls = layout.toList()
        defaults = original
        selection = null
        isEditing = edit
        desktopSurface.visibility = if (edit) GONE else VISIBLE
        editor.visibility = if (edit) VISIBLE else GONE
        refreshControls()
        requestApplyInsets()
        placeEditor()
    }

    fun clear() {
        showLayout(emptyList(), emptyList(), edit = false)
        visibility = GONE
    }

    fun releaseHeldInputs() {
        val pressed = held.values.flatten().toSet()
        held.clear()
        for (index in 0 until controlsLayer.childCount) {
            (controlsLayer.getChildAt(index) as GameKey).cancelTouch()
        }
        pressed.forEach { send(it, false) }
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        post { placeEditor() }
    }

    private fun safeArea(w: Int, h: Int): Rect {
        val left = min(w / 2, viewportInsets.left + dp(8))
        val top = min(h / 2, viewportInsets.top + dp(8))
        return Rect(left, top, max(left, w - viewportInsets.right - dp(8)), max(top, h - viewportInsets.bottom - dp(8)))
    }

    private fun controlBounds(control: GameControl, area: Rect): Rect {
        val areaWidth = area.width()
        val areaHeight = area.height()
        var w = (control.width * areaWidth).roundToInt().coerceAtLeast(dp(34)).coerceAtMost(areaWidth)
        var h = (control.height * areaHeight).roundToInt().coerceAtLeast(dp(34)).coerceAtMost(areaHeight)
        if (control.binding == GameBinding.Wasd) {
            w = min(w, h)
            h = w
        }
        val left = (area.left + control.x * areaWidth - w / 2f).roundToInt().coerceIn(area.left, area.right - w)
        val top = (area.top + control.y * areaHeight - h / 2f).roundToInt().coerceIn(area.top, area.bottom - h)
        return Rect(left, top, left + w, top + h)
    }

    private fun placeEditor() {
        if (!isEditing || width == 0) return
        val area = safeArea(width, height)
        val atBottom = selectedControl()?.y?.let { it < 0.4f } == true
        val gravity = Gravity.CENTER_HORIZONTAL or if (atBottom) Gravity.BOTTOM else Gravity.TOP
        val editorWidth = min(area.width(), dp(372))
        val left = area.left
        val right = width - area.right
        val top = area.top
        val bottom = height - area.bottom
        val current = editor.layoutParams as LayoutParams
        if (current.width == editorWidth && current.gravity == gravity && current.leftMargin == left &&
            current.rightMargin == right && current.topMargin == top && current.bottomMargin == bottom) return
        editor.layoutParams = LayoutParams(editorWidth, -2, gravity).apply { setMargins(left, top, right, bottom) }
    }

    private fun refreshControls() {
        controlsLayer.removeAllViews()
        for (control in controls) controlsLayer.addView(GameKey(control))
        refreshSelection()
    }

    private fun selectedControl() = controls.firstOrNull { it.id == selection }

    private fun refreshSelection() {
        for (index in controls.indices) (controlsLayer.getChildAt(index) as GameKey).refresh(controls[index])
        val selected = selectedControl()
        smaller.isEnabled = selected != null
        larger.isEnabled = selected != null
        opacityBtn.isEnabled = selected != null
        opacityBtn.text = if (selected != null) "透${(selected.alpha * 100).roundToInt()}%" else "透明度"
        binding.isEnabled = selected != null
        binding.text = if (selected?.binding == GameBinding.Wasd) (if (selected.floating) "浮动开" else "浮动关") else "绑定"
        add.isEnabled = controls.size < GameLayout.MAX_CONTROLS
        remove.isEnabled = selected != null
    }

    private fun replaceControl(control: GameControl) {
        val index = controls.indexOfFirst { it.id == control.id }
        if (index < 0) return
        controls = controls.toMutableList().apply { this[index] = control.fitted() }
        controlsLayer.requestLayout()
    }

    private fun resizeSelected(multiplier: Float) {
        val control = selectedControl() ?: return
        replaceControl(control.copy(width = control.width * multiplier, height = control.height * multiplier))
    }

    private fun cycleOpacitySelected() {
        val control = selectedControl() ?: return
        val levels = floatArrayOf(1.0f, 0.8f, 0.6f, 0.4f, 0.25f)
        val idx = levels.indexOfFirst { abs(it - control.alpha) < 0.08f }
        val next = levels[(idx + 1) % levels.size]
        replaceControl(control.copy(alpha = next))
        refreshSelection()
    }

    private fun deleteControl(control: GameControl) {
        controls = controls.filter { it.id != control.id }
        selection = null
        refreshControls()
        placeEditor()
    }

    private fun resetDraft() {
        controls = defaults.toList()
        selection = null
        refreshControls()
        placeEditor()
    }

    private fun chooseBinding(control: GameControl?) {
        if (control?.binding == GameBinding.Wasd) {
            replaceControl(control.copy(floating = !control.floating))
            refreshSelection()
            notice(if (!control.floating) "已开启浮动摇杆（向上推到底自动冲刺）" else "已切换为固定方向盘")
            return
        }
        val options = buildList<GameBinding> {
            addAll(GameLayout.builtInMacros)
            addAll(GameLayout.keyBindings)
            addAll(GameLayout.mouseBindings)
            if (control == null && controls.none { it.binding == GameBinding.Wasd }) add(GameBinding.Wasd)
        }
        val grid = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(8), dp(4), dp(8), dp(4))
            addView(editorButton("＋ 新建自定义组合键 / 宏") {
                dialog?.dismiss()
                openCustomMacroBuilder(control)
            }, LinearLayout.LayoutParams(-1, dp(40)).apply { setMargins(dp(2), dp(2), dp(2), dp(6)) })
            for (items in options.chunked(4)) {
                val row = editorRow(items.map { option ->
                    editorButton(option.label) {
                        dialog?.dismiss()
                        applyBindingChoice(control, option)
                    }.apply {
                        contentDescription = option.label
                        if (option == control?.binding) background = outline(Color.rgb(53, 91, 143), dp(7), Color.WHITE)
                    }
                })
                repeat(4 - items.size) { row.addView(View(context), LinearLayout.LayoutParams(0, 1, 1f)) }
                addView(row)
            }
        }
        showDialog(AlertDialog.Builder(context).setTitle(if (control == null) "添加按键" else "绑定按键")
            .setView(ScrollView(context).apply { addView(grid) }).setNegativeButton("取消", null))
    }

    private fun applyBindingChoice(control: GameControl?, option: GameBinding) {
        if (control == null) {
            val newControl = GameControl(
                UUID.randomUUID().toString(), option, 0.5f, 0.54f,
                if (option == GameBinding.Wasd) 0.28f else 0.12f,
                if (option == GameBinding.Wasd) 0.28f else 0.12f,
            ).fitted()
            controls = controls + newControl
            selection = newControl.id
            refreshControls()
        } else {
            replaceControl(control.copy(binding = option))
            refreshSelection()
        }
        placeEditor()
    }

    private fun openCustomMacroBuilder(control: GameControl?) {
        val existing = control?.binding as? GameBinding.Macro
        val steps = existing?.steps?.toMutableList() ?: mutableListOf()
        val container = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(12), dp(8), dp(12), dp(8))
        }
        val nameInput = EditText(context).apply {
            hint = "宏名称（1–16 字，如 一键连招）"
            setText(existing?.name.orEmpty())
            inputType = InputType.TYPE_CLASS_TEXT
            setSingleLine(true)
        }
        val summary = TextView(context).apply {
            textSize = 13f
            setPadding(0, dp(6), 0, dp(6))
        }
        var currentDelayMs = 40
        fun refreshSummary() {
            summary.text = if (steps.isEmpty()) "尚未添加步骤（最多 ${GameLayout.MAX_MACRO_STEPS} 步）"
            else steps.mapIndexed { idx, s ->
                val target = if (s.isMouse) GameLayout.mouseLabels[s.mouseButton] ?: "鼠标" else GameLayout.keyLabels[s.code] ?: s.code
                "${idx + 1}. $target (${s.delayMs}ms)"
            }.joinToString(" → ")
        }
        refreshSummary()
        val delayRow = editorRow(listOf(15, 40, 80, 150).map { delay ->
            editorButton("${delay}ms") {
                currentDelayMs = delay
                notice("下一步宏延迟已设为 ${delay}ms")
            }
        })
        val actionRow = editorRow(listOf(
            editorButton("＋ 添加键盘键") {
                if (steps.size >= GameLayout.MAX_MACRO_STEPS) {
                    notice("最多支持 ${GameLayout.MAX_MACRO_STEPS} 步宏指令")
                    return@editorButton
                }
                val keys = GameLayout.keyBindings
                AlertDialog.Builder(context).setTitle("选择按键步骤（延迟 ${currentDelayMs}ms）")
                    .setItems(keys.map { it.label }.toTypedArray()) { _, idx ->
                        steps.add(MacroStep(keys[idx].code, currentDelayMs))
                        refreshSummary()
                    }.setNegativeButton("取消", null).show()
            },
            editorButton("＋ 添加鼠标键") {
                if (steps.size >= GameLayout.MAX_MACRO_STEPS) {
                    notice("最多支持 ${GameLayout.MAX_MACRO_STEPS} 步宏指令")
                    return@editorButton
                }
                val mice = GameLayout.mouseBindings
                AlertDialog.Builder(context).setTitle("选择鼠标步骤（延迟 ${currentDelayMs}ms）")
                    .setItems(mice.map { it.label }.toTypedArray()) { _, idx ->
                        steps.add(MacroStep("", currentDelayMs, isMouse = true, mouseButton = mice[idx].button))
                        refreshSummary()
                    }.setNegativeButton("取消", null).show()
            },
            editorButton("删除末步") {
                if (steps.isNotEmpty()) {
                    steps.removeAt(steps.lastIndex)
                    refreshSummary()
                }
            },
        ))
        container.addView(nameInput)
        container.addView(TextView(context).apply { text = "步骤间隔延迟："; textSize = 12f })
        container.addView(delayRow)
        container.addView(actionRow)
        container.addView(summary)
        showDialog(AlertDialog.Builder(context).setTitle("自定义组合键 / 宏")
            .setView(ScrollView(context).apply { addView(container) })
            .setNegativeButton("取消", null)
            .setPositiveButton("确定") { _, _ ->
                val macro = GameLayout.validateCustomMacro(nameInput.text.toString(), steps)
                if (macro == null) {
                    notice("请填写 1–16 字名称并至少添加 1 个步骤")
                } else {
                    applyBindingChoice(control, macro)
                    notice("已创建宏「${macro.name}」（${macro.steps.size} 步），点击保存生效")
                }
            })
    }

    private fun layoutMenu() {
        showDialog(AlertDialog.Builder(context).setTitle("键位方案与共享")
            .setItems(arrayOf("搜索并应用键位预设（FPS / MOBA / MMO / RTS / 办公）", "复制当前布局", "从剪贴板导入")) { _, which ->
                when (which) {
                    0 -> choosePreset()
                    1 -> {
                        context.getSystemService(ClipboardManager::class.java)
                            .setPrimaryClip(ClipData.newPlainText("游戏键位布局", GameLayout.encode(controls)))
                        notice("键位布局已复制")
                    }
                    2 -> confirmImport()
                }
            }.setNegativeButton("取消", null))
    }

    private fun choosePreset() {
        val landscape = width >= height
        val container = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(12), dp(8), dp(12), dp(8))
        }
        val searchBox = EditText(context).apply {
            hint = "搜索游戏类型或关键词（如 FPS / 原神 / LOL / 办公）"
            inputType = InputType.TYPE_CLASS_TEXT
            setSingleLine(true)
        }
        val listBox = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
        fun renderMatches(query: String) {
            listBox.removeAllViews()
            val matches = GameLayout.searchPresets(landscape, query)
            if (matches.isEmpty()) {
                listBox.addView(TextView(context).apply {
                    text = "没有匹配的键位预设"
                    setPadding(dp(4), dp(8), dp(4), dp(8))
                })
                return
            }
            for (preset in matches) {
                listBox.addView(editorButton("${preset.name} · ${preset.category} (${preset.controls.size}键)") {
                    dialog?.dismiss()
                    controls = preset.controls
                    selection = null
                    refreshControls()
                    placeEditor()
                    notice("已载入「${preset.name}」，点击保存生效")
                }, LinearLayout.LayoutParams(-1, dp(42)).apply { setMargins(0, dp(3), 0, dp(3)) })
            }
        }
        renderMatches("")
        searchBox.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = renderMatches(s?.toString().orEmpty())
            override fun afterTextChanged(s: Editable?) = Unit
        })
        container.addView(searchBox)
        container.addView(listBox)
        showDialog(AlertDialog.Builder(context).setTitle("游戏键位方案库")
            .setView(ScrollView(context).apply { addView(container) })
            .setNegativeButton("取消", null))
    }

    private fun chooseControl() {
        if (controls.isEmpty()) return
        showDialog(AlertDialog.Builder(context).setTitle("选择按键")
            .setItems(controls.map { it.binding.label }.toTypedArray()) { _, index ->
                selection = controls[index].id
                refreshSelection()
                placeEditor()
            }.setNegativeButton("取消", null))
    }

    private fun confirmImport() {
        val clip = context.getSystemService(ClipboardManager::class.java).primaryClip
        val text = clip?.takeIf { it.itemCount == 1 && it.description.hasMimeType(ClipDescription.MIMETYPE_TEXT_PLAIN) }
            ?.getItemAt(0)?.text?.toString()
        val imported = GameLayout.decode(text)
        if (imported == null) {
            notice("剪贴板中没有有效的游戏键位布局")
            return
        }
        showDialog(AlertDialog.Builder(context).setTitle("导入布局")
            .setMessage("用剪贴板中的 ${imported.size} 个按键替换当前布局？保存后应用到此设备的当前方向。")
            .setNegativeButton("取消", null)
            .setPositiveButton("导入") { _, _ ->
                controls = imported
                selection = null
                refreshControls()
                placeEditor()
            })
    }

    private fun showDialog(builder: AlertDialog.Builder) {
        dialog?.dismiss()
        val shown = builder.create()
        dialog = shown
        shown.setOnDismissListener { if (dialog === shown) dialog = null }
        shown.show()
    }

    private fun changeHeld(id: String, desired: Set<GameBinding>) {
        val previous = held[id].orEmpty()
        if (previous == desired) return
        val other = held.asSequence().filter { it.key != id }.flatMap { it.value.asSequence() }.toSet()
        if (desired.isEmpty()) held.remove(id) else held[id] = desired
        for (key in previous - desired - other) {
            if (!send(key, false)) return
        }
        for (key in desired - previous - other) {
            if (!send(key, true)) return
        }
    }

    private inner class GameKey(initial: GameControl) : TextView(context) {
        private val controlId = initial.id
        private var currentBinding = initial.binding
        private var idleAlpha = initial.alpha
        private var floatingStick = initial.floating
        private var stickOriginX = 0f
        private var stickOriginY = 0f
        private var pointer = INVALID_POINTER
        private var startX = 0f
        private var startY = 0f
        private var origin: GameControl? = null
        private var dragging = false

        init {
            gravity = Gravity.CENTER
            textSize = 12f
            setTextColor(Color.rgb(237, 245, 255))
            isClickable = true
            isFocusable = true
            importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_YES
            setOnClickListener {
                if (isEditing) selectControl(controlId) else if (inputReady() && currentBinding != GameBinding.Wasd) {
                    changeHeld(controlId, setOf(currentBinding))
                    changeHeld(controlId, emptySet())
                }
            }
            refresh(initial)
        }

        fun refresh(control: GameControl) {
            currentBinding = control.binding
            idleAlpha = control.alpha
            floatingStick = control.floating
            alpha = idleAlpha
            val wasd = currentBinding == GameBinding.Wasd
            text = if (wasd) (if (floatingStick) "W↑\nA  ◎  D\nS" else "W\nA   ·   D\nS") else currentBinding.label
            contentDescription = if (wasd) "WASD 方向键" else currentBinding.label
            maxLines = if (wasd) 3 else 1
            ellipsize = TextUtils.TruncateAt.END
            val selected = isEditing && selection == controlId
            isSelected = selected
            val border = if (selected) Color.rgb(127, 193, 255) else Color.argb(155, 154, 184, 230)
            val fill = if (selected) Color.argb(218, 44, 81, 132) else Color.argb(165, 24, 38, 61)
            background = outline(fill, if (wasd) dp(180) else dp(12), border)
        }

        fun cancelTouch() {
            pointer = INVALID_POINTER
            origin = null
            alpha = idleAlpha
        }

        override fun onTouchEvent(event: MotionEvent): Boolean {
            if (event.actionMasked == MotionEvent.ACTION_DOWN) {
                if (!isEditing && !inputReady()) return false
                pointer = event.getPointerId(0)
                if (isEditing) {
                    selectControl(controlId)
                    origin = selectedControl()
                    startX = event.rawX
                    startY = event.rawY
                    dragging = false
                } else {
                    alpha = (idleAlpha * 0.68f).coerceAtLeast(0.2f)
                    stickOriginX = if (floatingStick) event.x else width / 2f
                    stickOriginY = if (floatingStick) event.y else height / 2f
                    if (currentBinding is GameBinding.Macro) {
                        send(currentBinding, true)
                    } else {
                        changeHeld(controlId, bindingsAt(event.x, event.y))
                    }
                }
                return true
            }
            val index = event.findPointerIndex(pointer)
            if (event.actionMasked == MotionEvent.ACTION_MOVE && index >= 0) {
                if (isEditing) dragTo(event)
                else if (currentBinding == GameBinding.Wasd) changeHeld(controlId, bindingsAt(event.getX(index), event.getY(index)))
            }
            val endingPointer = event.actionMasked == MotionEvent.ACTION_UP ||
                (event.actionMasked == MotionEvent.ACTION_POINTER_UP && event.getPointerId(event.actionIndex) == pointer)
            if (endingPointer || event.actionMasked == MotionEvent.ACTION_CANCEL) {
                if (isEditing && endingPointer && index == 0) dragTo(event)
                if (isEditing) placeEditor()
                else if (currentBinding !is GameBinding.Macro) changeHeld(controlId, emptySet())
                cancelTouch()
            }
            return true
        }

        private fun dragTo(event: MotionEvent) {
            val control = origin ?: return
            val dx = event.rawX - startX
            val dy = event.rawY - startY
            if (!dragging && abs(dx) < touchSlop && abs(dy) < touchSlop) return
            dragging = true
            val area = safeArea(controlsLayer.width, controlsLayer.height)
            if (area.width() == 0 || area.height() == 0) return
            replaceControl(control.copy(x = control.x + dx / area.width(), y = control.y + dy / area.height()))
        }

        private fun bindingsAt(x: Float, y: Float): Set<GameBinding> {
            if (currentBinding != GameBinding.Wasd) return setOf(currentBinding)
            val radius = (min(width, height) / 2f).coerceAtLeast(1f)
            val dx = (x - stickOriginX) / radius
            val dy = (y - stickOriginY) / radius
            return buildSet {
                if (dy < -0.22f) add(GameBinding.Key("KeyW"))
                if (dy > 0.22f) add(GameBinding.Key("KeyS"))
                if (dx < -0.22f) add(GameBinding.Key("KeyA"))
                if (dx > 0.22f) add(GameBinding.Key("KeyD"))
                if (floatingStick && dy < -0.88f && abs(dx) < 0.45f) add(GameBinding.Key("ShiftLeft"))
            }
        }
    }

    private fun selectControl(id: String) {
        selection = id
        refreshSelection()
    }

    private fun editorRow(buttons: List<Button>) = LinearLayout(context).apply {
        orientation = LinearLayout.HORIZONTAL
        for (item in buttons) addView(item, LinearLayout.LayoutParams(0, dp(38), 1f).apply {
            setMargins(dp(2), dp(2), dp(2), dp(2))
        })
    }

    private fun editorButton(label: String, action: () -> Unit) = Button(context).apply {
        text = label
        textSize = 12f
        isAllCaps = false
        setTextColor(Color.WHITE)
        setPadding(dp(4), 0, dp(4), 0)
        minWidth = 0
        minHeight = 0
        minimumWidth = 0
        minimumHeight = 0
        maxLines = 1
        ellipsize = TextUtils.TruncateAt.END
        background = outline(Color.rgb(42, 60, 88), dp(7), Color.rgb(84, 113, 155))
        setOnClickListener { action() }
    }

    private fun outline(fill: Int, radius: Int, edge: Int) = GradientDrawable().apply {
        setColor(fill)
        cornerRadius = radius.toFloat()
        setStroke(dp(1), edge)
    }

    private fun dp(value: Int) = (value * density).roundToInt()

    private companion object {
        const val INVALID_POINTER = -1
    }
}
