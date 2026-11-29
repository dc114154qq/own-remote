'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const inkId = /^[0-9a-f]{32}$/;
const inkDisplay = /^-?\d{1,16}$/;
const inkGrid = 4095;
const maxInkPoints = 128;

function validInkPoints(points) {
  if (!Array.isArray(points) || points.length > maxInkPoints) return false;
  for (const point of points) {
    if (!Array.isArray(point) || point.length !== 2) return false;
    for (const coordinate of point) {
      if (!Number.isInteger(coordinate) || coordinate < 0 || coordinate > inkGrid) return false;
    }
  }
  return true;
}

function captureExcluded(helper, window, signal) {
  const handle = window.getNativeWindowHandle();
  if (handle.length !== 8) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile(helper, ['--capture-excluded', handle.readBigUInt64LE().toString(16)],
      { windowsHide: true, timeout: 1500, signal }, (error) => resolve(!error && !signal.aborted));
  });
}

function createInkOverlay({ BrowserWindow, helper, qaDir, owner, bounds, failed }) {
  const controller = new AbortController();
  let overlay;
  let usable = false;

  function snapshot(active, points) {
    if (!qaDir) return;
    const filename = path.join(qaDir, 'view-ink.json');
    const temp = filename + '.tmp';
    const { session, request, display, epoch } = owner;
    fs.writeFileSync(temp, JSON.stringify({ active, visible: points.length !== 0, session, request, display, epoch, points }));
    fs.renameSync(temp, filename);
  }

  return {
    async open() {
      try {
        if (!qaDir) {
          overlay = new BrowserWindow({
            ...bounds, show: false, transparent: true, backgroundColor: '#00000000', frame: false,
            alwaysOnTop: true, focusable: false, skipTaskbar: true, resizable: false, movable: false,
            fullscreenable: false, hasShadow: false, enableLargerThanScreen: true,
            webPreferences: { preload: path.join(__dirname, 'view-ink-overlay-preload.js'),
              contextIsolation: true, sandbox: true, nodeIntegration: false, devTools: false }
          });
          overlay.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
          overlay.webContents.on('will-navigate', (event) => event.preventDefault());
          overlay.webContents.on('render-process-gone', failed);
          overlay.on('closed', () => { if (!controller.signal.aborted) failed(); });
          overlay.setIgnoreMouseEvents(true);
          overlay.setAlwaysOnTop(true, 'screen-saver');
          overlay.setContentProtection(true);
          await overlay.loadFile(path.join(__dirname, 'view-ink-overlay.html'));
          if (controller.signal.aborted) return false;
          overlay.showInactive();
          if (!await captureExcluded(helper, overlay, controller.signal)) return false;
        }
        if (controller.signal.aborted) return false;
        snapshot(true, []);
        usable = true;
        return true;
      } catch {
        return false;
      }
    },

    draw(points) {
      if (!usable || controller.signal.aborted) return false;
      try {
        if (overlay) overlay.webContents.send('view-ink:draw', points);
        snapshot(true, points);
        return true;
      } catch {
        return false;
      }
    },

    close() {
      controller.abort();
      try { if (overlay && !overlay.isDestroyed()) overlay.destroy(); } catch {}
      if (usable) {
        try { snapshot(false, []); } catch { /* Fixture cleanup must not affect the session. */ }
      }
      usable = false;
    }
  };
}

module.exports = { inkId, inkDisplay, validInkPoints, createInkOverlay };
