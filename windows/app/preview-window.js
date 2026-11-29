'use strict';

function previewPointerPosition(video, event, clamp = false) {
  if (!video.videoWidth || !video.videoHeight) return null;
  const box = video.getBoundingClientRect();
  const scale = Math.min(box.width / video.videoWidth, box.height / video.videoHeight);
  if (scale <= 0) return null;
  const width = video.videoWidth * scale;
  const height = video.videoHeight * scale;
  const x = (event.clientX - box.left - (box.width - width) / 2) / width;
  const y = (event.clientY - box.top - (box.height - height) / 2) / height;
  if (!Number.isFinite(x) || !Number.isFinite(y) || (!clamp && (x < 0 || y < 0 || x > 1 || y > 1))) return null;
  return { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) };
}

function createPreviewWindow({ claim, send, keyDown, keyUp, release, closed, localKeys, setWindowOptions, frameName = 'remote-preview' }) {
  const url = new URL('preview-window.html', window.location.href).href;
  const buttonMasks = [1, 4, 2];
  let state;

  function clearMove(view) {
    window.clearTimeout(view.moveTimer);
    view.moveTimer = undefined;
    view.move = null;
  }

  function relinquish(view) {
    clearMove(view);
    if (!view.owned) return;
    view.owned = false;
    const pointer = view.pointer;
    view.pointer = undefined;
    view.buttons.clear();
    if (pointer !== undefined && view.video?.hasPointerCapture(pointer)) view.video.releasePointerCapture(pointer);
    release(view.binding);
  }

  function canInput(view) {
    return state === view && view.mode === 'control' && view.binding && view.frameBinding === view.binding;
  }

  function setStatus(view) {
    if (!view.status) return;
    const mode = view.mode;
    view.status.textContent = mode === 'view' ? '仅观看' :
      canInput(view) ? '可操控' : '等待副屏画面';
  }

  function resetFrame(view) {
    if (view.frame !== undefined) view.video.cancelVideoFrameCallback(view.frame);
    view.frame = undefined;
    view.frameBinding = undefined;
  }

  function render(view) {
    const { video, binding } = view;
    if (!video) return;
    view.labelElement.textContent = view.label || '远程副屏';
    const title = view.label ? `${view.label} · 远程副屏` : '远程副屏';
    if (view.popup.document.title !== title) view.popup.document.title = title;
    if (video.srcObject !== view.stream) {
      resetFrame(view);
      video.srcObject = view.stream;
      if (view.stream) void video.play().catch(() => {});
    }
    if (binding && view.mode === 'control' && view.stream && view.frame === undefined && view.frameBinding !== binding) {
      view.frame = video.requestVideoFrameCallback(() => {
        view.frame = undefined;
        if (state !== view || view.binding !== binding) return;
        view.frameBinding = binding;
        setStatus(view);
      });
    }
    setStatus(view);
  }

  function stop(view, closeWindow) {
    if (state !== view) return;
    state = undefined;
    window.clearTimeout(view.loadTimer);
    relinquish(view);
    resetFrame(view);
    view.listeners?.abort();
    if (view.video) view.video.srcObject = null;
    if (closeWindow && !view.popup.closed) view.popup.close();
    closed();
  }

  function wire(view, document) {
    const { popup } = view;
    const video = document.getElementById('preview-window-video');
    const back = document.getElementById('preview-window-return');
    const pin = document.getElementById('preview-window-pin');
    const opacityInput = document.getElementById('preview-window-opacity');
    view.video = video;
    view.labelElement = document.getElementById('preview-window-label');
    view.status = document.getElementById('preview-window-status');
    view.pinned = false;
    view.opacity = 100;
    view.listeners = new AbortController();
    const { signal } = view.listeners;
    const on = (target, name, listener, options) => target.addEventListener(name, listener, { ...options, signal });
    const emit = (event) => canInput(view) && view.owned && send(view.binding, event);
    const takeInput = () => {
      if (!canInput(view) || !claim(view.binding)) return false;
      view.owned = true;
      return true;
    };
    const sendButton = (point, button, down) => {
      if (!emit({ type: 'button', button, down, ...point })) {
        if (!down) relinquish(view);
        return false;
      }
      if (down) view.buttons.add(button);
      else view.buttons.delete(button);
      return true;
    };

    on(back, 'click', () => stop(view, true));
    if (pin && setWindowOptions) {
      on(pin, 'click', () => {
        view.pinned = !view.pinned;
        pin.setAttribute('aria-pressed', String(view.pinned));
        pin.textContent = view.pinned ? '取消置顶' : '置顶';
        setWindowOptions(frameName, { alwaysOnTop: view.pinned, opacity: view.opacity });
      });
    }
    if (opacityInput && setWindowOptions) {
      on(opacityInput, 'input', () => {
        view.opacity = Number(opacityInput.value) || 100;
        setWindowOptions(frameName, { alwaysOnTop: view.pinned, opacity: view.opacity });
      });
    }
    on(popup, 'pagehide', () => stop(view, false));
    on(popup, 'blur', () => relinquish(view));
    on(video, 'blur', () => relinquish(view));
    on(popup, 'dragover', (event) => event.preventDefault());
    on(popup, 'drop', (event) => event.preventDefault());
    if (localKeys) {
      on(popup, 'keydown', (event) => localKeys(event, true), { capture: true });
      on(popup, 'keyup', (event) => localKeys(event, false), { capture: true });
    }
    on(video, 'contextmenu', (event) => event.preventDefault());
    on(video, 'pointercancel', () => relinquish(view));
    on(video, 'lostpointercapture', () => {
      if (view.buttons.size) relinquish(view);
    });
    on(video, 'pointerdown', (event) => {
      if (!event.isTrusted || event.button < 0 || event.button >= buttonMasks.length ||
          (view.pointer !== undefined && view.pointer !== event.pointerId)) return;
      const point = previewPointerPosition(video, event, view.buttons.size > 0);
      if (!point || !takeInput()) return;
      clearMove(view);
      if (!sendButton(point, event.button, true)) {
        if (view.buttons.size === 0) relinquish(view);
        return;
      }
      view.pointer = event.pointerId;
      video.focus({ preventScroll: true });
      if (!video.hasPointerCapture(event.pointerId)) video.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    on(video, 'pointerup', (event) => {
      if (!event.isTrusted || view.pointer !== event.pointerId) return;
      const point = previewPointerPosition(video, event, true);
      clearMove(view);
      if (!point) {
        relinquish(view);
        return;
      }
      for (const button of view.buttons) {
        if (!(event.buttons & buttonMasks[button])) sendButton(point, button, false);
      }
      if (!view.buttons.size) view.pointer = undefined;
      event.preventDefault();
    });
    on(video, 'pointermove', (event) => {
      if (!event.isTrusted || !canInput(view) || !view.owned ||
          (view.pointer !== undefined && event.pointerId !== view.pointer)) return;
      const point = previewPointerPosition(video, event, view.buttons.size > 0);
      if (!point) return;
      if (view.pointer === event.pointerId) {
        // Additional mouse buttons may change during a single pointer gesture.
        for (let button = 0; button < buttonMasks.length; button++) {
          const down = Boolean(event.buttons & buttonMasks[button]);
          if (view.buttons.has(button) !== down) {
            clearMove(view);
            if (!sendButton(point, button, down)) return;
          }
        }
      }
      view.move = point;
      if (view.moveTimer !== undefined) return;
      view.moveTimer = window.setTimeout(() => {
        const latest = view.move;
        clearMove(view);
        if (latest) emit({ type: 'move', ...latest });
      }, 16);
    });
    on(video, 'wheel', (event) => {
      if (!event.isTrusted || !view.owned || !canInput(view)) return;
      const point = previewPointerPosition(video, event);
      if (!point) return;
      clearMove(view);
      const scale = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 240 : 1;
      if (emit({ type: 'wheel', deltaX: event.deltaX * scale, deltaY: event.deltaY * scale, ...point })) event.preventDefault();
    }, { passive: false });
    on(video, 'keydown', (event) => {
      if (!event.isTrusted || !view.owned || !canInput(view)) return;
      if (event.code === 'KeyP' && event.ctrlKey && event.altKey && event.shiftKey) {
        relinquish(view);
        return;
      }
      if (keyDown(view.binding, event.code, event.repeat)) event.preventDefault();
    });
    on(video, 'keyup', (event) => {
      if (event.isTrusted && view.owned && canInput(view) && keyUp(view.binding, event.code)) event.preventDefault();
    });
    render(view);
  }

  function isOpen() {
    if (state?.popup.closed) stop(state, false);
    return Boolean(state);
  }

  return {
    isOpen,
    open() {
      if (isOpen()) return true;
      const popup = window.open(url, frameName, 'popup');
      if (!popup) return false;
      const view = { popup, buttons: new Set(), stream: null, mode: 'waiting' };
      state = view;
      const openedAt = performance.now();
      function findPage() {
        if (state !== view) return;
        if (!isOpen()) return;
        let document;
        try { document = popup.document; } catch { /* The child is still navigating to the packaged page. */ }
        if (document?.URL === url && document.getElementById('preview-window-video')) {
          wire(view, document);
          return;
        }
        if (performance.now() - openedAt >= 4000) stop(view, true);
        else view.loadTimer = window.setTimeout(findPage, 30);
      }
      findPage();
      return true;
    },
    update({ stream = null, label = '', mode = 'waiting', binding }) {
      if (!isOpen()) return;
      const view = state;
      if (view.binding !== binding || view.mode !== mode || view.stream !== stream) {
        relinquish(view);
        resetFrame(view);
      }
      view.stream = stream;
      view.label = label;
      view.mode = mode;
      view.binding = binding;
      render(view);
    },
    close() {
      if (state) stop(state, true);
    }
  };
}

if (typeof module !== 'undefined') module.exports = { createPreviewWindow, previewPointerPosition };
