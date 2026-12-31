package app.ownremote.client

import android.view.Surface
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.widget.FrameLayout

internal class HdrViewerSurface(
    private val sdr: SurfaceView,
    private val changed: (Boolean) -> Unit,
) : SurfaceHolder.Callback {
    val view = SurfaceView(sdr.context).apply {
        contentDescription = "远程 Windows 视频画面"
        isClickable = false
        isFocusable = false
        visibility = View.INVISIBLE
        holder.addCallback(this@HdrViewerSurface)
    }

    private var ready: ((Surface) -> Unit)? = null
    private var lost: (() -> Unit)? = null
    var active = false
        private set
    var waitingForFirstFrame = false
        private set

    fun waitForFirstFrame() {
        waitingForFirstFrame = true
        syncViewport()
        view.visibility = View.VISIBLE
    }

    fun prepare(onReady: (Surface) -> Unit, onLost: () -> Unit) {
        ready = onReady
        lost = onLost
        syncViewport()
        view.visibility = View.VISIBLE
        if (view.holder.surface.isValid) surfaceCreated(view.holder)
    }

    fun present() {
        if (active || lost == null) return
        active = true
        waitingForFirstFrame = false
        changed(true)
    }

    fun switchingSource() {
        active = false
        waitingForFirstFrame = true
        changed(false)
    }

    fun clear() {
        ready = null
        lost = null
        waitingForFirstFrame = false
        if (active) {
            active = false
            changed(false)
        }
        view.visibility = View.INVISIBLE
    }

    fun syncViewport() {
        val source = sdr.layoutParams as? FrameLayout.LayoutParams ?: return
        val target = view.layoutParams
        if (target == null || target.width != source.width || target.height != source.height) {
            view.layoutParams = FrameLayout.LayoutParams(source)
        }
        view.pivotX = sdr.pivotX
        view.pivotY = sdr.pivotY
        view.scaleX = sdr.scaleX
        view.scaleY = sdr.scaleY
        view.translationX = sdr.translationX
        view.translationY = sdr.translationY
    }

    override fun surfaceCreated(holder: SurfaceHolder) {
        val accepted = ready ?: return
        if (!holder.surface.isValid) return
        ready = null
        accepted(holder.surface)
    }

    override fun surfaceDestroyed(holder: SurfaceHolder) {
        val ended = lost
        clear()
        ended?.invoke()
    }

    override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) = Unit
}
