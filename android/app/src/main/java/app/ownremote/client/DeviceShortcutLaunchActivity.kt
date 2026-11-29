package app.ownremote.client

import android.app.Activity
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.graphics.drawable.Icon
import android.os.Bundle
import android.os.SystemClock

class DeviceShortcutLaunchActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null && intent.action == connectDeviceAction) {
            DeviceShortcutTarget.parse(intent.getStringExtra("origin"), intent.getStringExtra("peer"))?.let { target ->
                val token = handoff.stage(target, SystemClock.elapsedRealtime())
                startActivity(Intent(this, MainActivity::class.java)
                    .setAction(forwardAction)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                    .putExtra("handoff", token))
            }
        }
        finish()
    }

    companion object {
        private const val connectDeviceAction = "app.ownremote.client.action.CONNECT_DEVICE"
        private const val forwardAction = "app.ownremote.client.action.DEVICE_SHORTCUT_HANDOFF"
        private val handoff = DeviceShortcutHandoff()

        internal fun consume(intent: Intent): DeviceShortcutTarget? {
            if (intent.action != forwardAction) return null
            val token = runCatching { intent.getStringExtra("handoff") }.getOrNull()
            return handoff.consume(token, SystemClock.elapsedRealtime())
        }

        internal fun requestPin(context: Context, target: DeviceShortcutTarget, deviceName: String): Boolean {
            val manager = context.getSystemService(ShortcutManager::class.java) ?: return false
            if (!manager.isRequestPinShortcutSupported) return false
            val name = deviceName.trim().ifEmpty { "远程电脑" }
            val launch = Intent(context, DeviceShortcutLaunchActivity::class.java)
                .setAction(connectDeviceAction)
                .putExtra("origin", target.origin)
                .putExtra("peer", target.peer)
            val shortcut = ShortcutInfo.Builder(context, target.id)
                .setActivity(ComponentName(context, MainActivity::class.java))
                .setShortLabel(name)
                .setLongLabel("连接 $name")
                .setIcon(Icon.createWithResource(context, R.drawable.ic_device_shortcut))
                .setIntent(launch)
                .build()
            return manager.requestPinShortcut(shortcut, null)
        }
    }
}
