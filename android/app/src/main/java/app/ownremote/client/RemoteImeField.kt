package app.ownremote.client

import android.annotation.TargetApi
import android.content.Context
import android.os.Build
import android.view.KeyEvent
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputConnectionWrapper
import android.view.inputmethod.TextAttribute
import android.widget.EditText

internal class RemoteImeField(
    context: Context,
    private val active: () -> Boolean,
    private val committed: () -> Unit,
    private val key: (String) -> Unit,
) : EditText(context) {
    override fun onCreateInputConnection(info: EditorInfo): InputConnection? {
        val connection = super.onCreateInputConnection(info) ?: return null
        return if (Build.VERSION.SDK_INT >= 33) ModernRemoteConnection(connection) else RemoteConnection(connection)
    }

    private fun remoteKey(keyCode: Int): String? = when (keyCode) {
        KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> "Enter"
        KeyEvent.KEYCODE_DEL -> "Backspace"
        KeyEvent.KEYCODE_FORWARD_DEL -> "Delete"
        KeyEvent.KEYCODE_TAB -> "Tab"
        else -> null
    }

    fun clearInputState() {
        clearComposingText()
        editableText?.clear()
    }

    private fun isComposing(): Boolean =
        BaseInputConnection.getComposingSpanStart(editableText) >= 0

    private fun shouldEditLocally(): Boolean =
        !text.isNullOrEmpty() || isComposing()

    private open inner class RemoteConnection(target: InputConnection) : InputConnectionWrapper(target, false) {
        override fun commitText(text: CharSequence?, newCursorPosition: Int): Boolean {
            if (!active()) return false
            // Match UU Gc.a.commitText: intercept standalone LF/CR/CRLF before single-line
            // EditText filters can strip newline characters.
            if (text != null && isImeEnterCommit(text.toString())) {
                if (!isComposing() && !editableText.isNullOrEmpty()) committed()
                super.finishComposingText()
                editableText?.clear()
                key("Enter")
                return true
            }
            return super.commitText(text, newCursorPosition).also { if (it) committed() }
        }

        override fun setComposingText(text: CharSequence?, newCursorPosition: Int): Boolean =
            active() && super.setComposingText(text, newCursorPosition)

        override fun finishComposingText(): Boolean {
            if (!active()) return false
            return super.finishComposingText().also { if (it) committed() }
        }

        override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
            if (!active()) return false
            if (shouldEditLocally()) return super.deleteSurroundingText(beforeLength, afterLength)
            forwardDelete(beforeLength, afterLength)
            return true
        }

        override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int): Boolean {
            if (!active()) return false
            if (shouldEditLocally()) return super.deleteSurroundingTextInCodePoints(beforeLength, afterLength)
            forwardDelete(beforeLength, afterLength)
            return true
        }

        override fun sendKeyEvent(event: KeyEvent): Boolean {
            val code = remoteKey(event.keyCode) ?: return super.sendKeyEvent(event)
            if (!active()) return false
            if (isComposing() || (shouldEditLocally() && code != "Enter")) return super.sendKeyEvent(event)
            if (event.action == KeyEvent.ACTION_DOWN) key(code)
            return true
        }

        private fun forwardDelete(before: Int, after: Int) {
            repeat(before.coerceIn(0, 16)) { key("Backspace") }
            repeat(after.coerceIn(0, 16)) { key("Delete") }
        }
    }

    @TargetApi(33)
    private inner class ModernRemoteConnection(target: InputConnection) : RemoteConnection(target) {
        override fun commitText(text: CharSequence, newCursorPosition: Int, textAttribute: TextAttribute?): Boolean =
            commitText(text, newCursorPosition)
    }
}
