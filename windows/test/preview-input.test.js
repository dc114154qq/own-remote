'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { setImmediate } = require('node:timers/promises');
const vm = require('node:vm');

test('preview input requires an approved source, rotates tokens, and releases held input on ownership changes', async () => {
  const appPath = path.join(__dirname, '../app');
  const filename = path.join(appPath, 'main.js');
  const script = new vm.Script(fs.readFileSync(filename, 'utf8') + `
    win = fixture.win;
    ready = allowHosting = true;
    active = fixture.session;
    fixture.url = DISPLAY_URI;
    fixture.capture = () => ({ bounds: physicalDisplayBounds(fixture.display), info: allDisplaysInfo() });
    bindIpc();
  `, { filename });
  const primary = { id: 101, scaleFactor: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 },
    size: { width: 1920, height: 1080 } };
  const secondary = { id: 202, scaleFactor: 1.5, bounds: { x: -1280, y: 200, width: 1280, height: 720 },
    size: { width: 1280, height: 720 } };
  const fixture = {
    display: secondary,
    win: { webContents: { mainFrame: {}, send() {} }, isDestroyed: () => false },
    session: { id: 'test-session', role: 'host', authorized: true, directRestart: true,
      permission: ['view', 'input'], screen: '101' }
  };
  const bindings = new Map();
  const commands = [];
  let now = 100;
  let helper;
  const electron = {
    protocol: { registerSchemesAsPrivileged() {} },
    app: { commandLine: { getSwitchValue: () => '', appendSwitch() {} }, requestSingleInstanceLock: () => true,
      whenReady: () => new Promise(() => {}), on() {} },
    ipcMain: { handle: (channel, operation) => bindings.set(channel, operation) },
    screen: { getAllDisplays: () => [primary, secondary],
      dipToScreenRect: (_window, bounds) => bounds === secondary.bounds
        ? { x: -1920, y: 300, width: 1921, height: 1081 } : bounds }
  };
  script.runInNewContext({
    require(name) {
      if (name === 'electron') return electron;
      if (name === 'node:child_process') return { spawn() {
        helper = new EventEmitter();
        helper.stdin = Object.assign(new EventEmitter(), { writable: true, writableLength: 0,
          write: (line) => commands.push(line), end: (line) => commands.push(line) });
        return helper;
      } };
      if (name === './file-transfer') return { FileTransfer: class {} };
      if (name === 'ws') return {};
      return name.startsWith('.') ? require(path.resolve(appPath, name)) : require(name);
    },
    __dirname: appPath, fixture, process: { platform: 'win32', env: {} }, Buffer,
    performance: { now: () => now }, AbortSignal, setTimeout, clearTimeout
  });
  const sender = fixture.win.webContents;
  const physical = fixture.capture();
  assert.deepEqual(Array.from(physical.bounds), [-1920, 300, 1920, 1080]);
  assert.equal(physical.info[1].width, 1920);
  assert.equal(physical.info[1].height, 1080);
  sender.mainFrame.url = fixture.url;
  const request = (channel, value) => bindings.get(channel)({ sender, senderFrame: sender.mainFrame }, { id: 'test-session', ...value });
  const token = '1'.repeat(32);
  const next = '2'.repeat(32);
  const bind = (value = token) => request('remote:preview-input-bind', { display: '202', token: value, generation: 0 });
  const preview = (event, value = token) => request('remote:preview-input', { display: '202', token: value, event });
  const confirm = (generation = 0) => request('remote:preview-capture-confirm', { display: '202', generation });
  assert.equal(bind(), false);
  fixture.session.previewCaptureGrant = { display: '202', started: false, generation: 0, expires: now + 10_000 };
  assert.equal(confirm(), false);
  assert.equal(bind(), false);
  fixture.session.previewCaptureGrant.started = true;
  assert.equal(bind(), false);
  assert.equal(confirm(1), false);
  assert.equal(request('remote:view-only', { enabled: true }), true);
  assert.equal(confirm(), true);
  assert.equal(confirm(), false);
  assert.equal(bind(), false);
  now += 11_000;
  assert.equal(bind(), false);
  assert.equal(request('remote:view-only', { enabled: false }), true);
  assert.equal(bind(), true);
  assert.equal(preview({ type: 'button', x: 1, y: 1, button: 0, down: true }), true);
  assert.equal(preview({ type: 'wheel', x: 0, y: 0, deltaX: 20, deltaY: 120 }), true);
  assert.equal(preview({ type: 'relbutton', button: 0, down: true }), false);
  assert.equal(preview({ type: 'move', x: 1.1, y: 1 }), false);
  assert.equal(request('remote:input', { event: { type: 'key', code: 'Enter', down: true } }), true);
  assert.equal(preview({ type: 'key', code: 'KeyJ', down: true }), true);
  assert.deepEqual(commands, ['button|0|1|-1|1379\n', 'wheel-at|20|-120|-1920|300\n',
    'release\nkey|Enter|1\n', 'release\nkey|KeyJ|1\n']);
  assert.equal(request('remote:view-only', { enabled: true }), true);
  helper.emit('close');
  assert.equal(bind(next), false);
  assert.equal(preview({ type: 'release' }), false);
  assert.equal(request('remote:view-only', { enabled: false }), true);
  assert.equal(bind(), false);
  assert.equal(bind(next), true);
  assert.equal(preview({ type: 'release' }), false);
  await setImmediate();
  assert.equal(preview({ type: 'release' }, next), true);
  assert.equal(request('remote:capture-abandon', { display: '202', purpose: 'preview' }), true);
  assert.equal(preview({ type: 'release' }, next), false);
  assert.equal(bind('3'.repeat(32)), false);
});

test('multi-screen preview supports up to four concurrent secondary displays with independent tokens and input isolation', () => {
  const appPath = path.join(__dirname, '../app');
  const filename = path.join(appPath, 'main.js');
  const script = new vm.Script(fs.readFileSync(filename, 'utf8') + `
    win = fixture.win;
    ready = allowHosting = true;
    active = fixture.session;
    fixture.url = DISPLAY_URI;
    bindIpc();
  `, { filename });
  const displays = [101, 202, 303, 404, 505].map((id, idx) => ({
    id, scaleFactor: 1, bounds: { x: idx * 1920, y: 0, width: 1920, height: 1080 }, size: { width: 1920, height: 1080 }
  }));
  const fixture = {
    win: { webContents: { mainFrame: {}, send() {} }, isDestroyed: () => false },
    session: { id: 'multi-session', role: 'host', authorized: true, directRestart: true,
      permission: ['view', 'input'], screen: '101' }
  };
  const bindings = new Map();
  const commands = [];
  let now = 100;
  const electron = {
    protocol: { registerSchemesAsPrivileged() {} },
    app: { commandLine: { getSwitchValue: () => '', appendSwitch() {} }, requestSingleInstanceLock: () => true,
      whenReady: () => new Promise(() => {}), on() {} },
    ipcMain: { handle: (channel, operation) => bindings.set(channel, operation) },
    screen: { getAllDisplays: () => displays, dipToScreenRect: (_w, b) => b }
  };
  script.runInNewContext({
    require(name) {
      if (name === 'electron') return electron;
      if (name === 'node:child_process') return { spawn() {
        const helper = new EventEmitter();
        helper.stdin = Object.assign(new EventEmitter(), { writable: true, writableLength: 0,
          write: (line) => commands.push(line), end: (line) => commands.push(line) });
        return helper;
      } };
      if (name === './file-transfer') return { FileTransfer: class {} };
      if (name === 'ws') return {};
      return name.startsWith('.') ? require(path.resolve(appPath, name)) : require(name);
    },
    __dirname: appPath, fixture, process: { platform: 'win32', env: {} }, Buffer,
    performance: { now: () => now }, AbortSignal, setTimeout, clearTimeout
  });
  const sender = fixture.win.webContents;
  sender.mainFrame.url = fixture.url;
  const req = (channel, value) => bindings.get(channel)({ sender, senderFrame: sender.mainFrame }, { id: 'multi-session', ...value });
  const tokens = { '202': 'a'.repeat(32), '303': 'b'.repeat(32), '404': 'c'.repeat(32), '505': 'd'.repeat(32) };
  for (const id of ['202', '303', '404', '505']) {
    fixture.session.previewCaptureGrant = { display: id, started: true, generation: 0, expires: now + 10_000 };
    assert.equal(req('remote:preview-capture-confirm', { display: id, generation: 0 }), true);
    assert.equal(req('remote:preview-input-bind', { display: id, token: tokens[id], generation: 0 }), true);
  }
  // Clicking screen 202 then screen 303 automatically inserts 'release' between input owners.
  assert.equal(req('remote:preview-input', { display: '202', token: tokens['202'], event: { type: 'key', code: 'KeyA', down: true } }), true);
  assert.equal(req('remote:preview-input', { display: '303', token: tokens['303'], event: { type: 'key', code: 'KeyB', down: true } }), true);
  assert.equal(req('remote:preview-input', { display: '505', token: tokens['505'], event: { type: 'key', code: 'KeyD', down: true } }), true);
  // Cross-display token mismatch is rejected.
  assert.equal(req('remote:preview-input', { display: '303', token: tokens['202'], event: { type: 'key', code: 'KeyX', down: true } }), false);
  // Abandoning display 303 leaves display 202 and 505 active and working.
  assert.equal(req('remote:capture-abandon', { display: '303', purpose: 'preview' }), true);
  assert.equal(req('remote:preview-input', { display: '303', token: tokens['303'], event: { type: 'key', code: 'KeyB', down: false } }), false);
  assert.equal(req('remote:preview-input', { display: '505', token: tokens['505'], event: { type: 'key', code: 'KeyD', down: false } }), true);
  assert.deepEqual(commands, ['key|KeyA|1\n', 'release\nkey|KeyB|1\n', 'release\nkey|KeyD|1\n', 'key|KeyD|0\n']);
});
