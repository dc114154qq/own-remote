'use strict';

const hostCursorInterval = 1000 / 60;
const hostCursorRefresh = 750;
const hostCursorBitmapLimit = 32;
const hostCursorBitmapId = /^[0-9a-f]{16}$/;
const hostCursorShapes = new Set(['arrow', 'ibeam', 'hand', 'wait', 'crosshair', 'size-ns', 'size-ew', 'size-nesw', 'size-nwse',
  'forbidden', 'move']);

function hostCursorSample(sample) {
  if (sample?.visible === false) {
    if (sample.offScreen === true) {
      const result = { visible: false, offScreen: true };
      if (hostCursorShapes.has(sample.shape)) result.shape = sample.shape;
      if (typeof sample.bitmapId === 'string' && hostCursorBitmapId.test(sample.bitmapId)) result.bitmapId = sample.bitmapId;
      return result;
    }
    return { visible: false };
  }
  if (sample?.visible !== true || !Number.isFinite(sample.x) || sample.x < 0 || sample.x > 1 ||
      !Number.isFinite(sample.y) || sample.y < 0 || sample.y > 1) throw Error('光标采样无效。');
  const { x, y, shape, bitmapId } = sample;
  const result = { visible: true, x, y, shape: hostCursorShapes.has(shape) ? shape : 'arrow' };
  if (typeof bitmapId === 'string' && hostCursorBitmapId.test(bitmapId)) result.bitmapId = bitmapId;
  return result;
}

function createHostCursorTracker({ read, readBitmap, sendState, sendBitmap, sendPosition, allowed, failed,
  now = () => performance.now(), schedule = setTimeout, cancel = clearTimeout, push = false }) {
  let active;
  let reading = false;
  let refreshPending = false;
  let epoch = 0;
  let timer;

  function clearTimer() {
    if (timer !== undefined) cancel(timer);
    timer = undefined;
  }

  function state(run, enabled) {
    return sendState({ type: 'cursor-state', v: 1, display: run.display, epoch: run.epoch, enabled });
  }

  function stop() {
    const run = active;
    active = undefined;
    refreshPending = false;
    clearTimer();
    if (run?.published) state(run, false);
  }

  function refresh() {
    if (!active) return;
    if (reading) {
      if (push) refreshPending = true;
      return;
    }
    clearTimer();
    void tick(active);
  }

  async function tick(run) {
    timer = undefined;
    if (run !== active || reading) return;
    if (!allowed(run.display)) return stop();
    const started = now();
    reading = true;
    try {
      const value = await read(run.display);
      if (run !== active) return;
      if (!allowed(run.display)) return stop();
      if (value == null) return;
      const sample = hostCursorSample(value);
      if (!run.published) run.published = state(run, true) === true;
      const at = now();
      const last = run.last;
      const changed = !last || sample.visible !== last.visible || sample.offScreen !== last.offScreen ||
        sample.x !== last.x || sample.y !== last.y ||
        sample.shape !== last.shape || sample.bitmapId !== last.bitmapId;
      if (run.published && (sample.visible || sample.offScreen) && sample.bitmapId && sendBitmap && readBitmap && !run.sentBitmaps.has(sample.bitmapId)) {
        const bitmap = readBitmap(sample.bitmapId);
        if (bitmap && sendBitmap({ type: 'cursor-bitmap', v: 1, epoch: run.epoch, ...bitmap }) === true) {
          if (run.sentBitmaps.size >= hostCursorBitmapLimit) {
            const oldest = run.sentBitmaps.values().next().value;
            run.sentBitmaps.delete(oldest);
          }
          run.sentBitmaps.add(sample.bitmapId);
        }
      }
      if (run.published && (changed || at - run.sentAt >= hostCursorRefresh)) {
        const packet = { type: 'cursor-position', v: 1, epoch: run.epoch, seq: run.seq + 1, ...sample };
        if (sendPosition(packet) === true) {
          run.seq = packet.seq;
          run.last = sample;
          run.sentAt = at;
        }
        if (run.seq === 0xffffffff) throw Error('光标位置序号已用完。');
      }
    } catch (error) {
      if (active === run) {
        stop();
        failed(error);
      }
    } finally {
      reading = false;
      if (active) {
        const next = active;
        const interval = push && run.published ? hostCursorRefresh : hostCursorInterval;
        const delay = refreshPending || run !== next ? 0 : Math.max(0, interval - (now() - started));
        refreshPending = false;
        timer = schedule(() => { void tick(next); }, delay);
      }
    }
  }

  return {
    start(display) {
      if (active?.display === display) {
        if (!push) refresh();
        return;
      }
      stop();
      if (!allowed(display)) return;
      if (epoch === 0xffffffff) return failed(Error('光标状态序号已用完。'));
      active = { display, epoch: ++epoch, seq: 0, sentAt: -Infinity, sentBitmaps: new Set() };
      refresh();
    },
    stop,
    refresh,
  };
}

if (typeof module !== 'undefined' && module.exports) module.exports = { createHostCursorTracker };
