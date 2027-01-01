'use strict';

const { spawn } = require('node:child_process');
const zlib = require('node:zlib');
const { qualityFrameRates, defaultVideoFrameRate } = require('./video-quality');

const shapes = new Set(['arrow', 'ibeam', 'hand', 'wait', 'crosshair', 'size-ns', 'size-ew', 'size-nesw', 'size-nwse',
  'forbidden', 'move']);
const bitmapIdPattern = /^[0-9a-f]{16}$/;
const maxLineLength = 32768;
const maxBitmapDimension = 64;
const maxBitmapBase64 = 24576;

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) c = crcTable[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 4, 'ascii');
  data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length);
  return chunk;
}

function encodeRgbaPng(width, height, rgba) {
  if (!Number.isInteger(width) || width < 1 || width > maxBitmapDimension ||
      !Number.isInteger(height) || height < 1 || height > maxBitmapDimension ||
      !Buffer.isBuffer(rgba) || rgba.length !== width * height * 4) return null;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const idat = zlib.deflateSync(raw, { level: 6 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0))
  ]);
}

function nativeCursorBitmap(value) {
  if (!value || typeof value.id !== 'string' || !bitmapIdPattern.test(value.id) ||
      !Number.isInteger(value.width) || value.width < 1 || value.width > maxBitmapDimension ||
      !Number.isInteger(value.height) || value.height < 1 || value.height > maxBitmapDimension ||
      !Number.isInteger(value.hotspotX) || value.hotspotX < 0 || value.hotspotX >= value.width ||
      !Number.isInteger(value.hotspotY) || value.hotspotY < 0 || value.hotspotY >= value.height ||
      typeof value.rgba !== 'string' || value.rgba.length === 0 || value.rgba.length > maxBitmapBase64 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(value.rgba)) return null;
  const rgba = Buffer.from(value.rgba, 'base64');
  if (rgba.length !== value.width * value.height * 4) return null;
  const encoded = encodeRgbaPng(value.width, value.height, rgba);
  if (!encoded) return null;
  const png = encoded.toString('base64');
  if (png.length > maxBitmapBase64) return null;
  return { id: value.id, width: value.width, height: value.height, hotspotX: value.hotspotX, hotspotY: value.hotspotY, png };
}

function nativeCursor(value) {
  if (value.visible === false) {
    if (value.offScreen === true) {
      const result = { visible: false, offScreen: true };
      if (shapes.has(value.shape)) result.shape = value.shape;
      if (value.bitmapId !== undefined) {
        if (typeof value.bitmapId !== 'string' || !bitmapIdPattern.test(value.bitmapId)) return null;
        result.bitmapId = value.bitmapId;
      }
      return result;
    }
    return { visible: false };
  }
  if (value.visible !== true || !shapes.has(value.shape) ||
      ![value.x, value.y].every((coordinate) => Number.isFinite(coordinate) && coordinate >= 0 && coordinate <= 1)) return null;
  if (value.bitmapId !== undefined) {
    if (typeof value.bitmapId !== 'string' || !bitmapIdPattern.test(value.bitmapId)) return null;
    return { visible: true, x: value.x, y: value.y, shape: value.shape, bitmapId: value.bitmapId };
  }
  return { visible: true, x: value.x, y: value.y, shape: value.shape };
}

function frameTexture(value, size, lastSequence, lastTimestamp) {
  if (!Number.isInteger(value.slot) || value.slot < 0 || value.slot >= 3 ||
      !Number.isSafeInteger(value.sequence) || value.sequence <= lastSequence ||
      !Number.isSafeInteger(value.timestampUs) || value.timestampUs <= lastTimestamp ||
      value.width !== size.width || value.height !== size.height ||
      typeof value.ntHandle !== 'string' || !/^[0-9a-f]{16}$/.test(value.ntHandle) ||
      value.ntHandle === '0000000000000000') return null;
  const ntHandle = Buffer.alloc(8);
  ntHandle.writeBigUInt64LE(BigInt('0x' + value.ntHandle));
  return {
    pixelFormat: 'bgra', codedSize: size, visibleRect: { x: 0, y: 0, ...size },
    colorSpace: { primaries: 'bt709', transfer: 'srgb', matrix: 'rgb', range: 'full' },
    timestamp: value.timestampUs, handle: { ntHandle }
  };
}

function captureArgs(bounds, fps) {
  return ['--parent', String(process.pid), '--monitor-x', String(bounds.x + Math.floor(bounds.width / 2)),
    '--monitor-y', String(bounds.y + Math.floor(bounds.height / 2)), '--max-fps', String(fps)];
}

// Before activation the worker may only report that the GPU resources are ready.
function prepareNativeDesktop(binary, bounds, start = spawn, standby = false) {
  const child = start(binary, [...captureArgs(bounds, defaultVideoFrameRate), '--readback-on-hdr', standby ? '--standby' : '--wait-start'],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let state = 'waiting';
  let pending = '';
  function stop() {
    if (state === 'used' || state === 'stopped') return;
    state = 'stopped';
    if (child.stdin.writable) child.stdin.end('stop\n');
  }
  function prepared(chunk) {
    pending += chunk.toString();
    if (state !== 'waiting' || pending.length > 64) return stop();
    if (!pending.includes('\n')) return;
    if (pending !== '{"type":"prepared"}\n') return stop();
    state = 'ready';
  }
  child.stdout.on('data', prepared);
  child.stderr.on('data', stop);
  for (const stream of [child, child.stdin, child.stdout, child.stderr]) stream.on('error', stop);
  child.once('exit', stop);
  return {
    stop,
    ready: () => state === 'ready' && child.stdin.writable,
    take(current) {
      if (state !== 'ready' || !child.stdin.writable || ['x', 'y', 'width', 'height'].some(k => bounds[k] !== current[k])) {
        stop();
        return null;
      }
      state = 'used';
      child.stdout.off('data', prepared);
      child.stderr.off('data', stop);
      return child;
    }
  };
}

function openNativeCapture({ binary, bounds, target, sharedTexture, available, failed, cursorChanged, bitmapReady, readbackFrame,
  readbackOnHdr = false, maxFps = defaultVideoFrameRate, start = spawn, prepared, preferDxgi = false }) {
  const size = { width: bounds.width, height: bounds.height };
  let frameRate = maxFps && qualityFrameRates.has(maxFps) ? maxFps : defaultVideoFrameRate;
  const args = captureArgs(bounds, frameRate);
  if (readbackFrame) args.push(readbackOnHdr ? '--readback-on-hdr' : '--readback');
  const child = prepared ?? start(binary, args, { windowsHide: true, stdio: ['pipe', 'pipe', readbackFrame ? 'pipe' : 'ignore'] });
  let stopped = false;
  let ready = false;
  let sentFrame = false;
  let readback = Boolean(readbackFrame) && !readbackOnHdr;
  let transferring = false;
  let pending;
  let partial = '';
  let deadline;
  let lastSequence = 0;
  let lastTimestamp = 0;
  let reading;
  let readbackPixels;
  let readbackSequence = 0;
  let cursor;
  let displayColor = { hdrDisplay: false, bitsPerColor: 8 };
  let captureReady;
  const configured = new Promise((resolve) => { captureReady = resolve; });
  let firstFrame;
  const started = new Promise((resolve) => { firstFrame = resolve; });
  const borrowed = new Map();

  function stop() {
    if (stopped) return;
    stopped = true;
    pending = undefined;
    clearTimeout(deadline);
    captureReady(false);
    firstFrame(false);
    if (!child.stdin.destroyed) child.stdin.end('stop\n');
  }

  function fail() {
    if (stopped) return;
    stop();
    failed();
  }

  function acknowledge({ slot, sequence }) {
    if (!stopped && !child.stdin.destroyed) child.stdin.write(`ack ${slot} ${sequence}\n`);
  }

  function waitForFrame() {
    clearTimeout(deadline);
    deadline = setTimeout(fail, 3000);
    deadline.unref();
  }

  function frameDelivered() {
    sentFrame = true;
    waitForFrame();
    firstFrame(true);
  }

  function acknowledgeReadback(sequence) {
    if (stopped || !available() || !readbackSequence || sequence !== readbackSequence) return false;
    readbackSequence = 0;
    acknowledge({ slot: 0, sequence });
    frameDelivered();
    return true;
  }

  function setFrameRate(fps) {
    if (stopped || !available() || !child.stdin.writable || !fps || !qualityFrameRates.has(fps)) return false;
    if (fps === frameRate) return true;
    child.stdin.write(`fps ${fps}\n`);
    frameRate = fps;
    return true;
  }

  function queueFrame(value) {
    const textureInfo = frameTexture(value, size, lastSequence, lastTimestamp);
    if (!ready || !textureInfo || borrowed.has(value.slot) || pending?.value.slot === value.slot) return fail();
    if (!available()) return fail();
    lastSequence = value.sequence;
    lastTimestamp = value.timestampUs;
    const superseded = pending;
    pending = { value, textureInfo };
    if (superseded) acknowledge(superseded.value);
  }

  async function transferPending() {
    if (stopped || transferring || !pending) return;
    if (!available()) return fail();
    const { value, textureInfo } = pending;
    pending = undefined;
    transferring = true;
    borrowed.set(value.slot, value.sequence);
    let imported;
    try {
      imported = sharedTexture.importSharedTexture({ textureInfo, allReferencesReleased: () => {
        if (borrowed.get(value.slot) !== value.sequence) return;
        borrowed.delete(value.slot);
        acknowledge(value);
      } });
      await sharedTexture.sendSharedTexture({ frame: target.frame, importedSharedTexture: imported }, target.token);
      if (stopped) return;
      if (!available()) return fail();
      frameDelivered();
    } catch {
      if (!imported) {
        borrowed.delete(value.slot);
        acknowledge(value);
      }
      fail();
    } finally {
      try { imported?.release(); } catch { fail(); }
      transferring = false;
    }
    // A slow transfer can leave one newer frame pending. Skip any superseded textures.
    void transferPending();
  }

  function dispatch(line) {
    let value;
    try { value = JSON.parse(line); } catch { return fail(); }
    if (value?.type === 'ready' && !ready) {
      if (!available() || value.x !== bounds.x || value.y !== bounds.y ||
          value.width !== size.width || value.height !== size.height) return fail();
      displayColor = {
        ...(value.dxgi === true ? { dxgi: true } : {}),
        hdrDisplay: value.hdrDisplay === true,
        bitsPerColor: Number.isInteger(value.bitsPerColor) && value.bitsPerColor >= 6 && value.bitsPerColor <= 16
          ? value.bitsPerColor : 8
      };
      if (readbackOnHdr) {
        readback = Boolean(readbackFrame && value.readback === true && value.hdrDisplay === true &&
          size.width % 2 === 0 && size.height % 2 === 0);
      }
      ready = true;
      // Driver initialization and delivery of the first full I420 frame have separate budgets.
      if (readback) waitForFrame();
      captureReady(true);
    }
    else if (ready && value?.type === 'wgc-active') delete displayColor.dxgi;
    else if (value?.type === 'frame' && !readback) queueFrame(value);
    else if (ready && value?.type === 'readback' && readback) {
      const { sequence, timestampUs } = value;
      if (!available() || readbackSequence || !Number.isSafeInteger(sequence) || sequence <= lastSequence ||
          !Number.isSafeInteger(timestampUs) || timestampUs <= lastTimestamp) return fail();
      lastSequence = sequence;
      lastTimestamp = timestampUs;
      // The renderer acknowledges only after consuming the prior frame.
      readbackPixels ??= Buffer.allocUnsafeSlow(size.width * size.height * 3 / 2);
      reading = { pixels: readbackPixels, offset: 0, sequence, timestampUs };
    } else if (ready && !readback) dispatchCursor(value);
    else fail();
  }

  function dispatchCursor(value) {
    if (value?.type === 'cursor-bitmap') {
      const bitmap = nativeCursorBitmap(value);
      if (!bitmap) return fail();
      if (available()) bitmapReady?.(bitmap);
    }
    else if (value?.type === 'cursor') {
      const sample = nativeCursor(value);
      if (!sample) return fail();
      if (sample.visible === cursor?.visible && sample.offScreen === cursor?.offScreen &&
          sample.x === cursor?.x && sample.y === cursor?.y &&
          sample.shape === cursor?.shape && sample.bitmapId === cursor?.bitmapId) return;
      cursor = sample;
      if (available()) cursorChanged(sample);
    } else fail();
  }

  function readPackets(chunk) {
    let offset = 0;
    while (!stopped && offset < chunk.length) {
      if (reading) {
        const { pixels } = reading;
        const length = Math.min(chunk.length - offset, pixels.length - reading.offset);
        chunk.copy(pixels, reading.offset, offset, offset + length);
        reading.offset += length;
        offset += length;
        if (reading.offset === pixels.length) {
          const { sequence, timestampUs } = reading;
          reading = undefined;
          if (!available()) return fail();
          readbackSequence = sequence;
          try { readbackFrame({ sequence, timestampUs, pixels, ...size }); } catch { return fail(); }
        }
        continue;
      }
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline;
      if (partial.length + end - offset > maxLineLength) return fail();
      partial += chunk.toString('utf8', offset, end);
      if (newline < 0) break;
      const line = partial;
      partial = '';
      offset = newline + 1;
      dispatch(line);
    }
    void transferPending();
  }

  function readLines(stream, receive, drained) {
    let remainder = '';
    stream.setEncoding('utf8').on('data', (chunk) => {
      if (stopped) return;
      const lines = (remainder + chunk).split('\n');
      remainder = lines.pop();
      if (remainder.length > maxLineLength) return fail();
      for (const line of lines) {
        if (stopped) break;
        if (line.length > maxLineLength) return fail();
        receive(line);
      }
      drained?.();
    });
  }

  if (readbackFrame) {
    child.stdout.on('data', readPackets);
    readLines(child.stderr, (line) => {
      let value;
      try { value = JSON.parse(line); } catch { return fail(); }
      dispatchCursor(value);
    });
    child.stderr.on('error', fail);
    child.stderr.once('end', fail);
  } else {
    readLines(child.stdout, dispatch, transferPending);
  }
  child.stdout.on('error', fail);
  child.stdin.on('error', fail);
  child.once('error', fail);
  child.once('exit', fail);
  child.stdout.once('end', fail);
  if (prepared) child.stdin.write('fps ' + frameRate + (preferDxgi ? '\nstart-dxgi\n' : '\nstart\n'));
  deadline = setTimeout(fail, readbackFrame ? 4500 : 2500);
  deadline.unref();

  return {
    stop, configured, started, setFrameRate, acknowledgeReadback,
    useWindowCapture() {
      if (prepared && preferDxgi && !stopped && child.stdin.writable) child.stdin.write('use-wgc\n');
    },
    displayColor: () => ({ ...displayColor }),
    capturing: () => !stopped && ready && available(),
    usable: () => !stopped && sentFrame && available()
  };
}

module.exports = { encodeRgbaPng, frameTexture, nativeCursor, nativeCursorBitmap, openNativeCapture, prepareNativeDesktop };
