package app.ownremote.client

import android.app.AlertDialog
import android.content.Context
import android.graphics.BitmapFactory
import android.media.MediaPlayer
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import java.io.File
import java.util.concurrent.Executors

internal class RemoteMediaPreviewDialog(
    private val context: Context,
    private val session: RemoteSession,
    private val entry: RemoteFileEntry,
    private val kind: RemotePreviewKind,
    private val closed: () -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadExecutor()
    private val contentBox = FrameLayout(context).apply { visibility = View.GONE }
    private val status = TextView(context).apply {
        textSize = 14f
        contentDescription = "远端预览状态"
        accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        text = "正在请求预览…"
    }
    private val playback = Button(context).apply { isAllCaps = false; visibility = View.GONE }
    private var video: MediaPlayer? = null
    private var active = false
    private var finished = false
    private val dialog = AlertDialog.Builder(context)
        .setTitle(kind.title)
        .setView(makeContent())
        .setNegativeButton("关闭", null)
        .create().apply { window?.addFlags(WindowManager.LayoutParams.FLAG_SECURE) }

    private fun makeContent(): View = LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(14), dp(8), dp(14), dp(8))
        addView(TextView(context).apply { text = entry.name; textSize = 16f })
        val mediaHeight = (context.resources.displayMetrics.heightPixels * 48 / 100).coerceIn(dp(100), dp(420))
        addView(contentBox, LinearLayout.LayoutParams(-1, mediaHeight))
        addView(playback)
        addView(status, LinearLayout.LayoutParams(-1, -2).apply { topMargin = dp(8) })
    }

    fun show() {
        active = true
        dialog.setOnDismissListener { finish() }
        dialog.show()
        if (!session.previewRemoteFile(entry, ::update)) {
            status.text = "当前无法预览，请检查连接或进行中的传输。"
        }
    }

    fun dismiss() {
        finish()
        dialog.dismiss()
    }

    private fun finish() {
        if (finished) return
        finished = true
        active = false
        releaseVideo()
        contentBox.removeAllViews()
        session.closeRemotePreview()
        worker.shutdown()
        closed()
    }

    private fun update(update: RemotePreviewUpdate) {
        if (!active) return
        when (update) {
            is RemotePreviewUpdate.Progress -> status.text = update.message
            is RemotePreviewUpdate.Failed -> failure(update.message)
            is RemotePreviewUpdate.Ready -> when (kind) {
                RemotePreviewKind.IMAGE -> showImage(update.file)
                RemotePreviewKind.VIDEO -> showVideo(update.file)
            }
            RemotePreviewUpdate.Revoked -> dismiss()
        }
    }

    private fun failure(message: String) {
        releaseVideo()
        contentBox.removeAllViews()
        contentBox.visibility = View.GONE
        status.text = message
        session.closeRemotePreview()
    }

    private fun showImage(file: File) {
        worker.execute {
            val bitmap = runCatching {
                val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeFile(file.path, bounds)
                if (bounds.outMimeType !in supportedImageMime) return@runCatching null
                val sample = previewImageSample(bounds.outWidth, bounds.outHeight) ?: return@runCatching null
                BitmapFactory.decodeFile(file.path, BitmapFactory.Options().apply {
                    inSampleSize = sample
                    inScaled = false
                    inPreferredConfig = android.graphics.Bitmap.Config.ARGB_8888
                })
            }.getOrNull()
            main.post {
                if (!active) {
                    bitmap?.recycle()
                    return@post
                }
                if (bitmap == null) {
                    failure("无法预览此图片，请下载后用本机应用打开。")
                    return@post
                }
                contentBox.addView(ImageView(context).apply {
                    scaleType = ImageView.ScaleType.FIT_CENTER
                    contentDescription = "照片预览 ${entry.name}"
                    setImageBitmap(bitmap)
                }, FrameLayout.LayoutParams(-1, -1))
                contentBox.visibility = View.VISIBLE
                status.text = "照片已校验"
            }
        }
    }

    private fun showVideo(file: File) {
        val surface = SurfaceView(context).apply { contentDescription = "视频预览 ${entry.name}" }
        surface.holder.addCallback(object : SurfaceHolder.Callback {
            override fun surfaceCreated(holder: SurfaceHolder) {
                if (active) prepareVideo(file, surface, holder)
            }
            override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) = Unit
            override fun surfaceDestroyed(holder: SurfaceHolder) { releaseVideo() }
        })
        contentBox.addView(surface, FrameLayout.LayoutParams(-1, -1, Gravity.CENTER))
        contentBox.visibility = View.VISIBLE
    }

    private fun prepareVideo(file: File, surface: SurfaceView, holder: SurfaceHolder) {
        releaseVideo()
        val mistake = "手机无法播放此视频编码，请下载后用本机应用打开。"
        val media = MediaPlayer()
        video = media
        val opened = runCatching {
            file.inputStream().use { input ->
                val prefix = ByteArray(24)
                var count = 0
                while (count < prefix.size) {
                    val received = input.read(prefix, count, prefix.size - count)
                    if (received <= 0) break
                    count += received
                }
                if (!isPreviewVideoContainer(prefix.copyOf(count))) return@runCatching false
            }
            file.inputStream().use { input -> media.setDataSource(input.fd) }
            media.setDisplay(holder)
            media.setVideoScalingMode(MediaPlayer.VIDEO_SCALING_MODE_SCALE_TO_FIT)
            media.setOnPreparedListener { player ->
                if (!active || video !== player) return@setOnPreparedListener
                val width = player.videoWidth
                val height = player.videoHeight
                if (width !in 1..8192 || height !in 1..8192 || width.toLong() * height > 33_554_432L) {
                    failure("此视频分辨率超出预览范围。")
                    return@setOnPreparedListener
                }
                val boxWidth = contentBox.width
                val boxHeight = contentBox.height
                if (boxWidth > 0 && boxHeight > 0) {
                    val scale = minOf(boxWidth.toFloat() / width, boxHeight.toFloat() / height)
                    surface.layoutParams = FrameLayout.LayoutParams(
                        (width * scale).toInt().coerceAtLeast(1), (height * scale).toInt().coerceAtLeast(1), Gravity.CENTER,
                    )
                }
                status.text = "视频已校验"
                playback.text = "暂停"
                playback.visibility = View.VISIBLE
                playback.setOnClickListener {
                    if (player.isPlaying) {
                        player.pause()
                        playback.text = "继续播放"
                    } else {
                        player.start()
                        playback.text = "暂停"
                    }
                }
                if (runCatching { player.start() }.isFailure) failure(mistake)
            }
            media.setOnErrorListener { player, _, _ ->
                if (active && video === player) failure(mistake)
                true
            }
            media.setOnCompletionListener { player ->
                if (active && video === player) {
                    status.text = "播放结束"
                    playback.text = "重播"
                }
            }
            media.prepareAsync()
            true
        }.getOrDefault(false)
        if (!opened) failure(mistake)
    }

    private fun releaseVideo() {
        playback.setOnClickListener(null)
        playback.visibility = View.GONE
        val player = video
        video = null
        player?.release()
    }

    private fun dp(value: Int) = (value * context.resources.displayMetrics.density + 0.5f).toInt()

    private companion object {
        val supportedImageMime = setOf("image/jpeg", "image/png", "image/webp", "image/gif", "image/bmp")
    }
}
