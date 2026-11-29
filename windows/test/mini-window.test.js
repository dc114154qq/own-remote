'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { miniBounds, validMiniOpacity, enterMiniWindow, restoreMiniWindow } = require('../app/mini-window');

test('places mini-window on the assigned work area including negative origins', () => {
  assert.deepEqual(miniBounds({ x: -1920, y: 0, width: 1920, height: 1040 }), { x: -540, y: 690, width: 520, height: 330 });
  assert.deepEqual(miniBounds({ x: 0, y: -800, width: 490, height: 320 }), { x: 0, y: -800, width: 490, height: 320 });
  assert.deepEqual([0, 10, 55, 100, 101, '60', 50.5].map(validMiniOpacity), [false, true, true, true, false, false, false]);
});

test('preserves native maximized and normal window state through mini mode and restore', () => {
  const state = { bounds: { x: -1800, y: 20, width: 1200, height: 720 }, maximized: true,
    minimum: [720, 480], topmost: false, opacity: 0.84, maximizable: true };
  const win = {
    isFullScreen: () => false,
    getNormalBounds: () => state.bounds,
    isMaximized: () => state.maximized,
    getMinimumSize: () => state.minimum,
    isAlwaysOnTop: () => state.topmost,
    getOpacity: () => state.opacity,
    isMaximizable: () => state.maximizable,
    unmaximize: () => { state.maximized = false; },
    setMaximizable: (value) => { state.maximizable = value; },
    setMinimumSize: (...value) => { state.minimum = value; },
    setBounds: (value) => { state.bounds = value; },
    setOpacity: (value) => { state.opacity = value; },
    setAlwaysOnTop: (value) => { state.topmost = value; },
    maximize: () => { state.maximized = true; }
  };
  const area = { x: -1920, y: 0, width: 1920, height: 1040 };
  const saved = enterMiniWindow(win, area, 50);
  assert.deepEqual(state, { bounds: miniBounds(area), minimum: [360, 200], maximized: false,
    topmost: true, opacity: 0.5, maximizable: false });
  restoreMiniWindow(win, saved);
  assert.deepEqual(state, saved);

  const again = enterMiniWindow(win, area, 10);
  assert.equal(state.opacity, 0.1);
  restoreMiniWindow(win, again, { x: 0, y: 0, width: 1440, height: 900 });
  assert.deepEqual(state.bounds, { x: 0, y: 20, width: 1200, height: 720 });
  assert.equal(enterMiniWindow(win, { x: 0, y: 0, width: 320, height: 200 }, 100), null);
  assert.equal(enterMiniWindow({ isFullScreen: () => true }, area, 100), null);
});
