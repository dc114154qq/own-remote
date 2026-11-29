package app.ownremote.client

import java.nio.ByteBuffer
import java.nio.ByteOrder

internal object XInputButton {
    const val DPAD_UP = 0x0001
    const val DPAD_DOWN = 0x0002
    const val DPAD_LEFT = 0x0004
    const val DPAD_RIGHT = 0x0008
    const val START = 0x0010
    const val BACK = 0x0020
    const val LEFT_THUMB = 0x0040
    const val RIGHT_THUMB = 0x0080
    const val LEFT_SHOULDER = 0x0100
    const val RIGHT_SHOULDER = 0x0200
    const val GUIDE = 0x0400
    const val A = 0x1000
    const val B = 0x2000
    const val X = 0x4000
    const val Y = 0x8000
}

internal data class GamepadState(
    val buttons: Int = 0,
    val leftTrigger: Int = 0,
    val rightTrigger: Int = 0,
    val thumbLX: Int = 0,
    val thumbLY: Int = 0,
    val thumbRX: Int = 0,
    val thumbRY: Int = 0,
) {
    fun encode(seq: Int, slot: Int = 0, flags: Int = 1): ByteArray {
        val buf = ByteBuffer.allocate(FRAME_BYTES).order(ByteOrder.LITTLE_ENDIAN)
        buf.putInt(seq)
        buf.put(slot.coerceIn(0, 3).toByte())
        buf.put((flags and 0xFF).toByte())
        buf.putShort((buttons and 0xFFFF).toShort())
        buf.put(leftTrigger.coerceIn(0, 255).toByte())
        buf.put(rightTrigger.coerceIn(0, 255).toByte())
        buf.putShort(thumbLX.coerceIn(-32768, 32767).toShort())
        buf.putShort(thumbLY.coerceIn(-32768, 32767).toShort())
        buf.putShort(thumbRX.coerceIn(-32768, 32767).toShort())
        buf.putShort(thumbRY.coerceIn(-32768, 32767).toShort())
        return buf.array()
    }

    companion object {
        const val CHANNEL_LABEL = "gamepad-v1"
        const val FRAME_BYTES = 18
        val NEUTRAL = GamepadState()
    }
}
