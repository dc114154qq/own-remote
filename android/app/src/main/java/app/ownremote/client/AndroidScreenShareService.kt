package app.ownremote.client

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

internal class AndroidScreenShareService : Service() {
    private var owner: String? = null
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val current = request
        val token = intent?.getStringExtra(ownerKey)
        if (intent?.action == stopShare) {
            if (current != null && current.owner == token) current.stop()
            return START_NOT_STICKY
        }
        if (current == null || current.owner != token) {
            stopSelfResult(startId)
            return START_NOT_STICKY
        }
        if (owner == current.owner) return START_NOT_STICKY
        owner = current.owner
        val stop = PendingIntent.getService(this, 0, Intent(this, AndroidScreenShareService::class.java)
            .setAction(stopShare).putExtra(ownerKey, current.owner), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(notificationChannel, "屏幕共享", NotificationManager.IMPORTANCE_LOW),
        )
        val notification = Notification.Builder(this, notificationChannel)
            .setSmallIcon(android.R.drawable.ic_menu_view)
            .setContentTitle("正在共享本机屏幕")
            .setContentText("仅向本次批准的自有设备共享")
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setOngoing(true)
            .addAction(Notification.Action.Builder(null, "停止共享", stop).build())
            .build()
        try {
            if (Build.VERSION.SDK_INT >= 29) startForeground(notificationId, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
            else startForeground(notificationId, notification)
            current.start()
        } catch (_: Exception) {
            current.stop()
            stopSelf()
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        val previous = request?.takeIf { it.owner == owner }
        if (previous != null) request = null
        previous?.stop?.invoke()
        super.onDestroy()
    }

    private class Request(val owner: String, val start: () -> Unit, val stop: () -> Unit)

    companion object {
        private const val notificationChannel = "android-screen-share"
        private const val notificationId = 7183
        private const val stopShare = "app.ownremote.client.STOP_SCREEN_SHARE"
        private const val ownerKey = "owner"
        private var request: Request? = null

        fun start(context: Context, owner: String, onStart: () -> Unit, onStop: () -> Unit): Boolean {
            if (request != null) return false
            val active = Request(owner, onStart, onStop)
            request = active
            val intent = Intent(context, AndroidScreenShareService::class.java).putExtra(ownerKey, owner)
            return runCatching { context.startForegroundService(intent) }.isSuccess.also {
                if (!it && request === active) request = null
            }
        }

        fun stop(context: Context, owner: String) {
            if (request?.owner != owner) return
            request = null
            context.stopService(Intent(context, AndroidScreenShareService::class.java))
        }
    }
}
