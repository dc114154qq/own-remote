'use strict';

const cursorShapes = new Map([
  ['arrow', { x: 2, y: 2, path: 'M2 2 L2 19 L7 14 L10 21 L13 20 L10 13 L17 13 Z' }],
  ['ibeam', { x: 12, y: 12, path: 'M7 4 H17 M12 4 V20 M7 20 H17', line: true }],
  ['hand', { x: 8, y: 3, path: 'M8 13 V5 Q8 2 10 3 L11 5 V10 L13 8 L15 10 L17 9 L19 11 L21 11 V17 L18 22 H10 L5 15 Q4 12 6 12 Z' }],
  ['wait', { x: 12, y: 12, path: 'M6 3 H18 L16 8 L13 12 L16 16 L18 21 H6 L8 16 L11 12 L8 8 Z' }],
  ['crosshair', { x: 12, y: 12, path: 'M12 3 V9 M12 15 V21 M3 12 H9 M15 12 H21', line: true }],
  ['size-ns', { x: 12, y: 12, path: 'M12 3 L7 8 H10 V16 H7 L12 21 L17 16 H14 V8 H17 Z' }],
  ['size-ew', { x: 12, y: 12, path: 'M3 12 L8 7 V10 H16 V7 L21 12 L16 17 V14 H8 V17 Z' }],
  ['size-nesw', { x: 12, y: 12, path: 'M20 4 H13 L15 6 L6 15 L4 13 V20 H11 L9 18 L18 9 L20 11 Z' }],
  ['size-nwse', { x: 12, y: 12, path: 'M4 4 H11 L9 6 L18 15 L20 13 V20 H13 L15 18 L6 9 L4 11 Z' }],
  ['forbidden', { x: 12, y: 12, path: 'M18 18 L6 6 M20 12 A8 8 0 1 1 4 12 A8 8 0 1 1 20 12', line: true }],
  ['move', { x: 12, y: 12, path: 'M12 3 L8 7 H10 V10 H7 V8 L3 12 L7 16 V14 H10 V17 H8 L12 21 L16 17 H14 V14 H17 V16 L21 12 L17 8 V10 H14 V7 H16 Z' }],
]);

const cursorBitmapIdPattern = /^[0-9a-f]{16}$/;
const cursorBitmapMaxEntries = 32;

function cursorCounter(value) {
  return Number.isInteger(value) && value >= 1 && value <= 0xffffffff;
}

function isCursorState(packet) {
  return packet?.type === 'cursor-state' && packet.v === 1 && cursorCounter(packet.epoch) &&
    typeof packet.enabled === 'boolean' && typeof packet.display === 'string' && packet.display.length > 0 && packet.display.length <= 80;
}

function isCursorBitmap(packet) {
  return packet?.type === 'cursor-bitmap' && packet.v === 1 && cursorCounter(packet.epoch) &&
    typeof packet.id === 'string' && cursorBitmapIdPattern.test(packet.id) &&
    Number.isInteger(packet.width) && packet.width >= 1 && packet.width <= 64 &&
    Number.isInteger(packet.height) && packet.height >= 1 && packet.height <= 64 &&
    Number.isInteger(packet.hotspotX) && packet.hotspotX >= 0 && packet.hotspotX < packet.width &&
    Number.isInteger(packet.hotspotY) && packet.hotspotY >= 0 && packet.hotspotY < packet.height &&
    typeof packet.png === 'string' && packet.png.length >= 24 && packet.png.length <= 24576 &&
    packet.png.startsWith('iVBORw0KGgo') && /^[A-Za-z0-9+/]+={0,2}$/.test(packet.png);
}

function isCursorPosition(packet) {
  return packet?.type === 'cursor-position' && packet.v === 1 && cursorCounter(packet.epoch) && cursorCounter(packet.seq) &&
    (packet.visible === false || (packet.visible === true && cursorShapes.has(packet.shape) &&
      (packet.bitmapId === undefined || (typeof packet.bitmapId === 'string' && cursorBitmapIdPattern.test(packet.bitmapId))) &&
      Number.isFinite(packet.x) && packet.x >= 0 && packet.x <= 1 &&
      Number.isFinite(packet.y) && packet.y >= 0 && packet.y <= 1));
}

function cursorVideoPoint(video, viewport, x, y) {
  const frame = video.getBoundingClientRect();
  const parent = viewport.getBoundingClientRect();
  const scale = Math.min(frame.width / video.videoWidth, frame.height / video.videoHeight);
  if (!(scale > 0) || !Number.isFinite(scale)) return undefined;
  const width = video.videoWidth * scale;
  const height = video.videoHeight * scale;
  const point = {
    x: frame.left - parent.left + (frame.width - width) / 2 + width * x,
    y: frame.top - parent.top + (frame.height - height) / 2 + height * y,
  };
  if (point.x >= 0 && point.x <= parent.width && point.y >= 0 && point.y <= parent.height) return point;
}

function createCursorOverlay({ video, viewport, canvas, canPaint, canPredict = () => false, hostScale = () => 1,
  now = () => performance.now(), decodeBitmap } = {}) {
  let epoch = 0;
  let state;
  let position;
  let earlyPosition;
  let frame;
  let paintFrame;
  let prediction;
  let predictionTimer;
  let ready = false;
  let drawnKey;
  let drawnScale;
  const bitmaps = new Map();

  const loadBitmap = decodeBitmap || ((packet, onReady) => {
    if (typeof Image !== 'function') return null;
    const img = new Image();
    img.onload = () => onReady(img);
    img.src = `data:image/png;base64,${packet.png}`;
    return img;
  });

  function hide() {
    canvas.hidden = true;
    viewport.removeAttribute('data-remote-cursor');
  }

  function paint() {
    paintFrame = undefined;
    if (!ready || !state || !canPaint(state.display) || !position?.visible) return hide();
    const chosen = prediction && canPredict() && now() < prediction.until ? prediction : position;
    const point = cursorVideoPoint(video, viewport, chosen.x, chosen.y);
    if (!point) return hide();
    const scale = window.devicePixelRatio || 1;
    const rawHostScale = Number(hostScale());
    const hostDpi = Number.isFinite(rawHostScale) && rawHostScale >= 1 && rawHostScale <= 4 ? rawHostScale : 1;
    const custom = position.bitmapId ? bitmaps.get(position.bitmapId) : undefined;
    if (custom?.ready && custom.image) {
      const cssWidth = custom.width / hostDpi;
      const cssHeight = custom.height / hostDpi;
      const hotX = custom.hotspotX / hostDpi;
      const hotY = custom.hotspotY / hostDpi;
      const key = `bmp:${custom.id}@${hostDpi}`;
      if (drawnKey !== key || drawnScale !== scale) {
        canvas.width = Math.max(1, Math.round(cssWidth * scale));
        canvas.height = Math.max(1, Math.round(cssHeight * scale));
        canvas.style.width = `${cssWidth}px`;
        canvas.style.height = `${cssHeight}px`;
        const context = canvas.getContext('2d');
        context.clearRect?.(0, 0, canvas.width, canvas.height);
        context.drawImage(custom.image, 0, 0, canvas.width, canvas.height);
        drawnKey = key;
        drawnScale = scale;
      }
      canvas.style.transform = `translate3d(${point.x - hotX}px, ${point.y - hotY}px, 0)`;
    } else {
      const shape = cursorShapes.get(position.shape);
      const key = `shape:${position.shape}`;
      if (drawnKey !== key || drawnScale !== scale) {
        canvas.width = canvas.height = Math.round(24 * scale);
        canvas.style.width = '';
        canvas.style.height = '';
        const context = canvas.getContext('2d');
        context.scale(scale, scale);
        context.lineJoin = 'round';
        context.lineCap = 'round';
        const path = new Path2D(shape.path);
        context.strokeStyle = '#101010';
        context.lineWidth = shape.line ? 3.5 : 1.4;
        context.stroke(path);
        if (shape.line) {
          context.strokeStyle = '#fff';
          context.lineWidth = 1.5;
          context.stroke(path);
        } else {
          context.fillStyle = '#fff';
          context.fill(path);
        }
        drawnKey = key;
        drawnScale = scale;
      }
      canvas.style.transform = `translate3d(${point.x - shape.x}px, ${point.y - shape.y}px, 0)`;
    }
    canvas.hidden = false;
    viewport.setAttribute('data-remote-cursor', '');
  }

  function schedulePaint() {
    if (paintFrame === undefined) paintFrame = requestAnimationFrame(paint);
  }

  function cancelPaint() {
    if (frame !== undefined) video.cancelVideoFrameCallback(frame);
    if (paintFrame !== undefined) cancelAnimationFrame(paintFrame);
    frame = paintFrame = undefined;
    ready = false;
    clearPrediction();
    hide();
  }

  function sync() {
    if (!state || !canPaint(state.display)) return cancelPaint();
    if (ready) return schedulePaint();
    if (frame !== undefined) return;
    const pending = state;
    frame = video.requestVideoFrameCallback(() => {
      frame = undefined;
      if (state !== pending || !canPaint(pending.display)) return;
      ready = true;
      schedulePaint();
    });
  }

  function clearPosition() {
    position = undefined;
  }

  function clearPrediction() {
    clearTimeout(predictionTimer);
    predictionTimer = undefined;
    prediction = undefined;
  }

  function predict(point) {
    if (!ready || !state || !canPaint(state.display) || !canPredict() || !position?.visible ||
        ![point.x, point.y].every((value) => Number.isFinite(value) && value >= 0 && value <= 1)) return;
    prediction = { ...point, until: now() + 200 };
    if (predictionTimer === undefined) predictionTimer = setTimeout(expirePrediction, 200);
    schedulePaint();
  }

  function expirePrediction() {
    const remaining = prediction ? prediction.until - now() : 0;
    if (remaining > 0) {
      predictionTimer = setTimeout(expirePrediction, remaining);
    } else {
      clearPrediction();
      schedulePaint();
    }
  }

  function receivePosition(packet) {
    if (!isCursorPosition(packet) || packet.epoch < epoch) return;
    if (packet.epoch > epoch) {
      if (!earlyPosition || packet.epoch > earlyPosition.epoch ||
          (packet.epoch === earlyPosition.epoch && packet.seq > earlyPosition.seq)) earlyPosition = packet;
      return;
    }
    if (!state || (position && packet.seq <= position.seq)) return;
    position = packet;
    if (prediction && Math.abs(packet.x - prediction.x) < 0.002 && Math.abs(packet.y - prediction.y) < 0.002) clearPrediction();
    if (!position.visible) {
      clearPrediction();
      hide();
    }
    else if (ready) schedulePaint();
  }

  function receiveBitmap(packet) {
    if (!isCursorBitmap(packet) || !state || packet.epoch !== epoch) return;
    if (bitmaps.has(packet.id)) {
      const existing = bitmaps.get(packet.id);
      bitmaps.delete(packet.id);
      bitmaps.set(packet.id, existing);
      return;
    }
    if (bitmaps.size >= cursorBitmapMaxEntries) bitmaps.delete(bitmaps.keys().next().value);
    const entry = {
      epoch: packet.epoch, id: packet.id, width: packet.width, height: packet.height,
      hotspotX: packet.hotspotX, hotspotY: packet.hotspotY, image: null, ready: false
    };
    bitmaps.set(packet.id, entry);
    entry.image = loadBitmap(packet, (img) => {
      if (bitmaps.get(packet.id) !== entry || entry.epoch !== epoch) return;
      entry.image = img;
      entry.ready = true;
      if (ready && position?.visible && position.bitmapId === entry.id) schedulePaint();
    });
  }

  function reset() {
    cancelPaint();
    clearPosition();
    bitmaps.clear();
    drawnKey = undefined;
    state = earlyPosition = undefined;
  }

  const resize = new ResizeObserver(sync);
  resize.observe(viewport);
  const transform = new MutationObserver(sync);
  transform.observe(video, { attributes: true, attributeFilter: ['style'] });
  video.addEventListener('resize', sync);
  document.addEventListener('fullscreenchange', sync);

  return {
    state(packet) {
      if (!isCursorState(packet) || packet.epoch < epoch || (packet.enabled && packet.epoch === epoch)) return;
      if (!packet.enabled && state?.epoch === packet.epoch && state.display !== packet.display) return;
      epoch = packet.epoch;
      cancelPaint();
      clearPosition();
      bitmaps.clear();
      drawnKey = undefined;
      if (packet.enabled) {
        state = { display: packet.display, epoch };
        if (earlyPosition?.epoch === epoch) receivePosition(earlyPosition);
      } else state = undefined;
      if (earlyPosition?.epoch <= epoch) earlyPosition = undefined;
      sync();
    },
    bitmap: receiveBitmap,
    position: receivePosition,
    predict,
    endPrediction() {
      if (!prediction) return;
      clearPrediction();
      schedulePaint();
    },
    sync,
    reset,
    close() {
      reset();
      resize.disconnect();
      transform.disconnect();
      video.removeEventListener('resize', sync);
      document.removeEventListener('fullscreenchange', sync);
    },
  };
}

if (typeof module !== 'undefined' && module.exports) module.exports = { createCursorOverlay, isCursorBitmap, isCursorPosition, isCursorState, cursorVideoPoint };
