'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const fs = require('node:fs');
const { cursorVideoPoint, isCursorBitmap } = require('../app/cursor-overlay');
const { createHostCursorTracker } = require('../app/host-cursor-tracker');

const samplePngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

const state = (epoch, enabled) => ({ type: 'cursor-state', v: 1, display: 'one', epoch, enabled });
const position = (epoch, seq, x, visible = true) => ({ type: 'cursor-position', v: 1, epoch, seq, visible, x, y: 0.5, shape: 'arrow' });

function viewerFixture({ hostScale = 1 } = {}) {
  let frameId = 0;
  const frames = new Map();
  const paints = new Map();
  let now = 0;
  const observer = class { observe() {} disconnect() {} };
  const drawnImages = [];
  const context = { scale() {}, stroke() {}, fill() {}, clearRect() {}, drawImage: (...args) => drawnImages.push(args) };
  const canvas = { hidden: true, style: {}, getContext: () => context };
  const box = { width: 800, height: 600, left: 0, top: 0 };
  const viewport = { getBoundingClientRect: () => box, setAttribute() {}, removeAttribute() {} };
  const video = {
    videoWidth: 1920, videoHeight: 1080, getBoundingClientRect: () => box,
    requestVideoFrameCallback: (callback) => (frames.set(++frameId, callback), frameId),
    cancelVideoFrameCallback: (id) => frames.delete(id),
    addEventListener() {}, removeEventListener() {},
  };
  const sandbox = {
    MutationObserver: observer, ResizeObserver: observer, Path2D: class {}, window: { devicePixelRatio: 1 },
    document: { addEventListener() {}, removeEventListener() {} },
    setTimeout, clearTimeout,
    requestAnimationFrame: (callback) => (paints.set(++frameId, callback), frameId),
    cancelAnimationFrame: (id) => paints.delete(id),
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../app/cursor-overlay'), 'utf8'), sandbox);
  let painting = true;
  let predicting = false;
  let remoteScale = hostScale;
  const pendingDecodes = [];
  const cursor = sandbox.createCursorOverlay({
    video, viewport, canvas, canPaint: (display) => painting && display === 'one',
    canPredict: () => predicting, hostScale: () => remoteScale, now: () => now,
    decodeBitmap: (packet, onReady) => {
      const img = { id: packet.id };
      pendingDecodes.push(() => onReady(img));
      return img;
    }
  });
  const drain = (queue) => { for (const [id, callback] of [...queue]) { queue.delete(id); callback(); } };
  return { cursor, canvas, drawnImages, decodeAll: () => { while (pendingDecodes.length) pendingDecodes.shift()(); },
    setPainting: (value) => { painting = value; cursor.sync(); },
    setHostScale: (value) => { remoteScale = value; },
    predictionAllowed: (value) => { predicting = value; }, advance: (ms) => { now += ms; },
    frame: () => drain(frames), paint: () => drain(paints) };
}

test('viewer paints the newest sample only after a native frame and drops stale epochs across disable and reset', (t) => {
  const { cursor, canvas, frame, paint, setPainting } = viewerFixture();
  t.after(() => cursor.close());
  cursor.position(position(1, 2, 0.5));
  cursor.state(state(1, true));
  cursor.position(position(1, 1, 0.9));
  paint();
  assert.equal(canvas.hidden, true);
  frame();
  paint();
  assert.equal(canvas.hidden, false);
  assert.equal(canvas.style.transform, 'translate3d(398px, 298px, 0)');
  cursor.position(position(1, 3, 0.2, false));
  assert.equal(canvas.hidden, true);
  cursor.position(position(1, 4, 0.7));
  paint();
  assert.equal(canvas.hidden, false);
  cursor.state(state(1, false));
  cursor.state(state(1, true));
  cursor.position(position(1, 5, 0.9));
  frame();
  paint();
  assert.equal(canvas.hidden, true);
  setPainting(false);
  cursor.state(state(2, true));
  cursor.position(position(2, 1, 0.5));
  frame();
  paint();
  assert.equal(canvas.hidden, true);
  setPainting(true);
  frame();
  paint();
  assert.equal(canvas.hidden, false);
  cursor.reset();
  cursor.position(position(2, 2, 0.9));
  cursor.state(state(2, true));
  frame();
  paint();
  assert.equal(canvas.hidden, true);
});

test('cursor geometry follows viewport letterboxing and zoom without drawing outside the cropped viewport', () => {
  const viewport = { getBoundingClientRect: () => ({ left: 20, top: 40, width: 800, height: 600 }) };
  let frame = { left: 20, top: 40, width: 800, height: 600 };
  const video = { videoWidth: 1920, videoHeight: 1080, getBoundingClientRect: () => frame };
  assert.deepEqual(cursorVideoPoint(video, viewport, 0, 0), { x: 0, y: 75 });
  frame = { left: -380, top: -260, width: 1600, height: 1200 };
  assert.deepEqual(cursorVideoPoint(video, viewport, 0.5, 0.5), { x: 400, y: 300 });
  assert.equal(cursorVideoPoint(video, viewport, 0, 0), undefined);
});

test('absolute mouse prediction requires a live visible overlay and settles on the newest host sample', (t) => {
  const { cursor, canvas, frame, paint, predictionAllowed, advance } = viewerFixture();
  t.after(() => cursor.close());
  cursor.state(state(1, true));
  cursor.position(position(1, 1, 0.5));
  predictionAllowed(true);
  cursor.predict({ x: 0.8, y: 0.5 });
  frame();
  paint();
  assert.equal(canvas.style.transform, 'translate3d(398px, 298px, 0)');
  cursor.predict({ x: 0.8, y: 0.5 });
  cursor.position(position(1, 2, 0.6));
  paint();
  assert.equal(canvas.style.transform, 'translate3d(638px, 298px, 0)');
  advance(201);
  cursor.sync();
  paint();
  assert.equal(canvas.style.transform, 'translate3d(478px, 298px, 0)');
  cursor.predict({ x: 0.9, y: 0.5 });
  cursor.position(position(1, 3, 0.6, false));
  paint();
  assert.equal(canvas.hidden, true);
  cursor.position(position(1, 4, 0.6));
  predictionAllowed(false);
  cursor.predict({ x: 0.9, y: 0.5 });
  paint();
  assert.equal(canvas.style.transform, 'translate3d(478px, 298px, 0)');
});

test('host tracker serializes sample reads and reissues its epoch with a fresh display', async () => {
  let due;
  let tickAt = 0;
  const requests = [];
  const states = [];
  const positions = [];
  const tracker = createHostCursorTracker({
    read: (display) => new Promise((resolve) => requests.push({ display, resolve })),
    sendState: (event) => { states.push(event); return true; },
    sendPosition: (event) => { positions.push(event); return true; },
    allowed: () => true,
    failed: assert.fail,
    now: () => tickAt,
    schedule: (callback) => { due = callback; return 1; },
    cancel: () => { due = undefined; },
  });
  tracker.start('one');
  tracker.start('two');
  assert.deepEqual(requests.map(({ display }) => display), ['one']);
  requests[0].resolve({ visible: true, x: 0.2, y: 0.5 });
  await Promise.resolve();
  assert.deepEqual(states, []);
  due();
  assert.deepEqual(requests.map(({ display }) => display), ['one', 'two']);
  requests[1].resolve({ visible: false });
  await Promise.resolve();
  assert.deepEqual(states, [{ ...state(2, true), display: 'two' }]);
  assert.deepEqual(positions, [{ type: 'cursor-position', v: 1, epoch: 2, seq: 1, visible: false }]);
  tickAt = 750;
  due();
  requests[2].resolve({ visible: false });
  await Promise.resolve();
  assert.equal(positions.at(-1).seq, 2);
  tracker.stop();
  assert.deepEqual(states.at(-1), { ...state(2, false), display: 'two' });
  assert.equal(due, undefined);
});

test('an unread cursor sample does not publish a hidden cursor or poison the initial epoch', async () => {
  let sample = null;
  const states = [];
  const positions = [];
  const tracker = createHostCursorTracker({
    push: true, read: () => sample,
    sendState: (event) => Boolean(states.push(event)),
    sendPosition: (event) => Boolean(positions.push(event)),
    allowed: () => true, failed: assert.fail, schedule: () => 1, cancel() {}
  });
  tracker.start('one');
  await Promise.resolve();
  assert.deepEqual(states, []);
  assert.deepEqual(positions, []);
  sample = { visible: true, x: 0.2, y: 0.5, shape: 'arrow' };
  tracker.refresh();
  await Promise.resolve();
  assert.equal(states[0].enabled, true);
  assert.equal(positions[0].epoch, states[0].epoch);
  assert.equal(positions[0].visible, true);
  sample = { visible: false };
  tracker.refresh();
  await Promise.resolve();
  assert.equal(positions[1].visible, false);
});

test('a change from native capture publishes immediately and idle samples keep the overlay alive', async () => {
  let due;
  let delay;
  let now = 0;
  let x = 0.2;
  const packets = [];
  const tracker = createHostCursorTracker({
    push: true, read: () => ({ visible: true, x, y: 0.5, shape: 'arrow' }),
    sendState: () => true, sendPosition: (packet) => { packets.push(packet); return true; },
    allowed: () => true, failed: assert.fail, now: () => now,
    schedule: (callback, wait) => { due = callback; delay = wait; return 1; }, cancel: () => { due = undefined; }
  });
  tracker.start('one');
  await Promise.resolve();
  assert.equal(packets[0].x, 0.2);
  assert.equal(delay, 750);
  now = 10;
  x = 0.4;
  tracker.refresh();
  await Promise.resolve();
  assert.equal(packets[1].x, 0.4);
  now = 760;
  due();
  await Promise.resolve();
  assert.equal(packets[2].seq, 3);
  tracker.stop();
});

test('custom cursor bitmaps are validated, sent once per epoch, and rendered aligned to hotspot with stock fallback', async (t) => {
  const validBitmap = {
    type: 'cursor-bitmap', v: 1, epoch: 1, id: 'fedcba9876543210',
    width: 32, height: 32, hotspotX: 16, hotspotY: 16, png: samplePngBase64
  };
  assert.equal(isCursorBitmap(validBitmap), true);
  assert.equal(isCursorBitmap({ ...validBitmap, hotspotX: 32 }), false);
  assert.equal(isCursorBitmap({ ...validBitmap, width: 65 }), false);
  assert.equal(isCursorBitmap({ ...validBitmap, png: 'AAAA' }), false);

  const { cursor, canvas, drawnImages, decodeAll, frame, paint } = viewerFixture();
  t.after(() => cursor.close());
  cursor.state(state(1, true));
  cursor.position({ ...position(1, 1, 0.5), bitmapId: validBitmap.id });
  frame();
  paint();
  // Before bitmap arrives, falls back to stock arrow hotspot (2, 2).
  assert.equal(canvas.style.transform, 'translate3d(398px, 298px, 0)');
  assert.equal(drawnImages.length, 0);

  cursor.bitmap(validBitmap);
  decodeAll();
  paint();
  assert.equal(drawnImages.length, 1);
  assert.equal(canvas.style.width, '32px');
  assert.equal(canvas.style.height, '32px');
  assert.equal(canvas.style.transform, 'translate3d(384px, 284px, 0)');

  // Host tracker sends each custom bitmap at most once per epoch, and re-sends on a new epoch.
  const sentBitmaps = [];
  const sentPositions = [];
  const tracker = createHostCursorTracker({
    push: true,
    read: () => ({ visible: true, x: 0.5, y: 0.5, shape: 'arrow', bitmapId: validBitmap.id }),
    readBitmap: (id) => id === validBitmap.id ? {
      id, width: 32, height: 32, hotspotX: 16, hotspotY: 16, png: samplePngBase64
    } : null,
    sendState: () => true,
    sendBitmap: (packet) => { sentBitmaps.push(packet); return true; },
    sendPosition: (packet) => { sentPositions.push(packet); return true; },
    allowed: () => true, failed: assert.fail, schedule: () => 1, cancel: () => {}
  });
  tracker.start('one');
  await Promise.resolve();
  tracker.refresh();
  await Promise.resolve();
  assert.equal(sentBitmaps.length, 1);
  assert.equal(sentBitmaps[0].epoch, 1);
  assert.equal(sentPositions[0].bitmapId, validBitmap.id);
  tracker.start('two');
  await Promise.resolve();
  assert.equal(sentBitmaps.length, 2);
  assert.equal(sentBitmaps[1].epoch, 2);
  tracker.stop();
});

test('cursor overlay normalizes HiDPI bitmaps by hostScale, stays visible across UDP silence, and host sends offScreen bitmaps', async (t) => {
  const hiDpiBitmap = {
    type: 'cursor-bitmap', v: 1, epoch: 1, id: '1122334455667788',
    width: 48, height: 48, hotspotX: 3, hotspotY: 0, png: samplePngBase64
  };
  const { cursor, canvas, decodeAll, frame, paint, advance } = viewerFixture({ hostScale: 1.5 });
  t.after(() => cursor.close());
  cursor.state(state(1, true));
  cursor.position({ ...position(1, 1, 0.5), bitmapId: hiDpiBitmap.id });
  cursor.bitmap(hiDpiBitmap);
  decodeAll();
  frame();
  paint();
  assert.equal(canvas.hidden, false);
  assert.equal(canvas.style.width, '32px');
  assert.equal(canvas.style.height, '32px');
  assert.equal(canvas.style.transform, 'translate3d(398px, 300px, 0)');

  // Transient UDP silence must not expire an active cursor overlay.
  advance(5000);
  cursor.sync();
  paint();
  assert.equal(canvas.hidden, false);

  // Off-screen cursor on another monitor still delivers its real bitmap over the reliable channel.
  const sentBitmaps = [];
  const sentPositions = [];
  const tracker = createHostCursorTracker({
    push: true,
    read: () => ({ visible: false, offScreen: true, shape: 'arrow', bitmapId: hiDpiBitmap.id }),
    readBitmap: (id) => id === hiDpiBitmap.id ? {
      id, width: 48, height: 48, hotspotX: 3, hotspotY: 0, png: samplePngBase64
    } : null,
    sendState: () => true,
    sendBitmap: (packet) => { sentBitmaps.push(packet); return true; },
    sendPosition: (packet) => { sentPositions.push(packet); return true; },
    allowed: () => true, failed: assert.fail, schedule: () => 1, cancel: () => {}
  });
  tracker.start('one');
  await Promise.resolve();
  assert.equal(sentBitmaps.length, 1);
  assert.equal(sentBitmaps[0].id, hiDpiBitmap.id);
  assert.deepEqual(sentPositions[0], {
    type: 'cursor-position', v: 1, epoch: 1, seq: 1,
    visible: false, offScreen: true, shape: 'arrow', bitmapId: hiDpiBitmap.id
  });
  tracker.stop();
});
