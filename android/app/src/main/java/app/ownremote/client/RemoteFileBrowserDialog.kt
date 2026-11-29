package app.ownremote.client

import android.app.AlertDialog
import android.content.Context
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import java.text.NumberFormat

internal class RemoteFileBrowserDialog(
    private val context: Context,
    private val session: RemoteSession,
    private val dismissed: () -> Unit,
) {
    private data class Directory(val id: String, val name: String)

    private val path = mutableListOf(Directory("", "共享目录"))
    private val rows = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
    private val breadcrumbs = TextView(context).apply { textSize = 15f }
    private val status = TextView(context).apply {
        textSize = 13f
        contentDescription = "远端文件状态"
        accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
    }
    private val seen = mutableSetOf<String>()
    private val entryActions = mutableListOf<Pair<Button, Boolean>>()
    private var filter = RemoteFileFilter.ALL
    private var nextOffset: Int? = null
    private var busy = false
    private var showing = false
    private var preview: RemoteMediaPreviewDialog? = null
    private val up = button("上一级") {
        if (path.size > 1) {
            path.removeAt(path.lastIndex)
            load()
        }
    }
    private val reload = button("刷新") { load() }
    private val more = button("再显示") { nextOffset?.let(::load) }
    private val filters = RemoteFileFilter.entries.map { choice ->
        choice to button(choice.label) {
            filter = choice
            load()
        }
    }
    private val dialog = AlertDialog.Builder(context)
        .setTitle("浏览远端文件")
        .setView(content())
        .setNegativeButton("关闭", null)
        .create().apply { window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE) }

    fun show() {
        if (showing) return
        showing = true
        dialog.setOnDismissListener {
            showing = false
            preview?.dismiss()
            session.cancelRemoteBrowse()
            dismissed()
        }
        dialog.show()
        load()
    }

    fun dismiss() {
        showing = false
        preview?.dismiss()
        session.cancelRemoteBrowse()
        dialog.dismiss()
    }

    private fun content(): View {
        val layout = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(14), dp(8), dp(14), dp(8))
        }
        layout.addView(breadcrumbs)
        layout.addView(actionRow(up, reload))
        layout.addView(actionRow(*filters.map { it.second }.toTypedArray()))
        val scroll = ScrollView(context).apply { addView(rows) }
        // Keep the controls visible on narrow landscape screens, including tablets in split-screen.
        val maxHeight = maxOf(dp(82), context.resources.displayMetrics.heightPixels * 36 / 100)
        layout.addView(scroll, ViewGroup.LayoutParams(-1, minOf(dp(280), maxHeight)))
        layout.addView(more)
        layout.addView(status)
        return layout
    }

    private fun updateControls() {
        up.isEnabled = !busy && path.size > 1
        reload.isEnabled = !busy
        for ((choice, button) in filters) {
            button.isSelected = choice == filter
            button.isEnabled = !busy && choice != filter
        }
        for ((action, allowed) in entryActions) action.isEnabled = allowed && !busy
        more.isEnabled = !busy
        more.visibility = if (nextOffset != null) View.VISIBLE else View.GONE
    }

    private fun load(offset: Int = 0) {
        if (!showing || busy) return
        if (offset == 0) {
            seen.clear()
            entryActions.clear()
            rows.removeAllViews()
            nextOffset = null
            breadcrumbs.text = path.joinToString(" / ") { it.name }
        }
        busy = true
        status.text = "正在读取文件列表…"
        updateControls()
        session.browseFiles(path.last().id, filter, offset) { page ->
            if (!showing) return@browseFiles
            busy = false
            if (page == null) {
                status.text = "无法读取该目录，请刷新或返回上级。"
            } else {
                for (entry in page.entries) if (seen.add(entry.id)) addEntry(entry)
                nextOffset = page.nextOffset
                status.text = when {
                    seen.isNotEmpty() -> "已显示 ${seen.size} 项"
                    nextOffset != null -> "本页没有可访问的条目，可继续浏览。"
                    else -> "此目录没有匹配的文件或文件夹。"
                }
            }
            updateControls()
        }
    }

    private fun addEntry(entry: RemoteFileEntry) {
        val allowed = entry.directory || entry.downloadable
        val actionLabel = if (entry.directory) "打开" else "下载"
        val button = button(actionLabel) {
            if (!showing || busy) return@button
            if (entry.directory) {
                path.add(Directory(entry.id, entry.name))
                load()
            } else request(entry)
        }.apply { contentDescription = "$actionLabel ${entry.name}" }
        entryActions.add(button to allowed)
        val summary = TextView(context).apply {
            val details = when {
                entry.directory -> "文件夹"
                !entry.downloadable -> "超过单文件 64 GiB 上限"
                else -> NumberFormat.getIntegerInstance().format(entry.size) + " 字节"
            }
            text = "${entry.name}\n$details"
            textSize = 14f
        }
        val previewKind = entry.previewKind().takeIf { session.canPreviewRemoteFile() }
        val previewButton = previewKind?.let { kind ->
            button("预览") { showPreview(entry, kind) }.apply {
                contentDescription = "预览 ${entry.name}"
                entryActions.add(this to true)
            }
        }
        rows.addView(LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            addView(summary, LinearLayout.LayoutParams(0, -2, 1f))
            previewButton?.let { addView(it, LinearLayout.LayoutParams(-2, -2)) }
            addView(button, LinearLayout.LayoutParams(-2, -2))
        })
    }

    private fun showPreview(entry: RemoteFileEntry, kind: RemotePreviewKind) {
        if (!showing || busy || preview != null || !session.canPreviewRemoteFile()) return
        preview = RemoteMediaPreviewDialog(context, session, entry, kind) {
            preview = null
        }.also { it.show() }
    }

    private fun request(entry: RemoteFileEntry) {
        busy = true
        status.text = "正在校验远端文件…"
        updateControls()
        session.requestRemoteFile(entry) { accepted ->
            if (!showing) return@requestRemoteFile
            if (accepted) dismiss()
            else {
                busy = false
                status.text = "无法下载，请刷新列表后重试。"
                updateControls()
            }
        }
    }

    private fun button(label: String, click: () -> Unit) = Button(context).apply {
        text = label
        isAllCaps = false
        setOnClickListener { click() }
    }

    private fun actionRow(vararg buttons: Button) = LinearLayout(context).apply {
        orientation = LinearLayout.HORIZONTAL
        for (button in buttons) addView(button, LinearLayout.LayoutParams(0, -2, 1f))
    }

    private fun dp(value: Int) = (value * context.resources.displayMetrics.density + 0.5f).toInt()
}
