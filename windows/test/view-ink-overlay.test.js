'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { setImmediate } = require('node:timers/promises');
const vm = require('node:vm');

const filename = path.join(__dirname, '../app/view-ink-overlay.js');
const source = fs.readFileSync(filename, 'utf8');

function fixture() {
  const steps = [];
  let nativeCheck;
  class Overlay extends EventEmitter {
    destroyed = false;
    constructor(options) {
      super();
      steps.push(['created', options]);
      this.webContents = Object.assign(new EventEmitter(), {
        setWindowOpenHandler() {},
        send(channel, points) { steps.push(['draw', channel, points]); }
      });
    }
    setIgnoreMouseEvents(enabled) { steps.push(['ignore', enabled]); }
    setAlwaysOnTop(enabled, level) { steps.push(['top', enabled, level]); }
    setContentProtection(enabled) { steps.push(['protection', enabled]); }
    async loadFile() { steps.push(['load']); }
    showInactive() { steps.push(['show-inactive']); }
    getNativeWindowHandle() { return Buffer.from([120, 86, 52, 18, 0, 0, 0, 0]); }
    isDestroyed() { return this.destroyed; }
    destroy() {
      this.destroyed = true;
      steps.push(['destroy']);
      this.emit('closed');
    }
  }
  const sandbox = {
    module: { exports: {} }, __dirname: path.dirname(filename), AbortController,
    require(name) {
      if (name !== 'node:child_process') return require(name);
      return { execFile(executable, args, options, callback) {
        steps.push(['native', executable, args, options]);
        nativeCheck = callback;
      } };
    }
  };
  vm.runInNewContext(source, sandbox, { filename });
  const { createInkOverlay } = sandbox.module.exports;
  return {
    steps,
    overlay: createInkOverlay({ BrowserWindow: Overlay, helper: 'helper.exe', owner: {},
      bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, failed: () => steps.push(['failed']) }),
    reply(error) { nativeCheck(error); }
  };
}

test('a protected click-through overlay stays blank until native exclusion is confirmed', async () => {
  const { steps, overlay, reply } = fixture();
  const opening = overlay.open();
  await setImmediate();
  const options = steps[0][1];
  assert.deepEqual([options.x, options.width, options.show, options.focusable, options.transparent], [-1920, 1920, false, false, true]);
  assert.deepEqual(steps.map(([kind]) => kind), ['created', 'ignore', 'top', 'protection', 'load', 'show-inactive', 'native']);
  assert.equal(steps.at(-1)[2].join(' '), '--capture-excluded 12345678');
  assert.equal(overlay.draw([[5, 10]]), false);
  reply(null);
  assert.equal(await opening, true);
  assert.equal(overlay.draw([[5, 10]]), true);
  assert.deepEqual(steps.at(-1), ['draw', 'view-ink:draw', [[5, 10]]]);
  overlay.close();
  assert.equal(overlay.draw([[5, 10]]), false);
  assert.deepEqual(steps.at(-1), ['destroy']);
});

test('native refusal and teardown during native verification cannot issue a draw', async () => {
  const refused = fixture();
  const opening = refused.overlay.open();
  await setImmediate();
  refused.reply(Error('Capture exclusion unavailable'));
  assert.equal(await opening, false);
  assert.equal(refused.overlay.draw([[5, 10]]), false);
  refused.overlay.close();

  const disconnected = fixture();
  const pending = disconnected.overlay.open();
  await setImmediate();
  disconnected.overlay.close();
  disconnected.reply(null);
  assert.equal(await pending, false);
  assert.equal(disconnected.overlay.draw([[5, 10]]), false);
  assert.deepEqual(disconnected.steps.at(-1), ['destroy']);
});
