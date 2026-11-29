'use strict';

const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createClipboardImages } = require('../app/clipboard-image');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPioAAAAASUVORK5CYII=', 'base64');
const width = 1;
const height = 1;
const image = { isEmpty: () => false, getSize: () => ({ width, height }), toPNG: () => png };

const channelFactory = fs.readFileSync(path.join(__dirname, '../app/clipboard-image-channel.js'), 'utf8');

function imageChannel() {
  let now = 0;
  let allowed = false;
  let available = false;
  const packets = [];
  const statuses = [];
  const channel = { readyState: 'open', bufferedAmount: 0, send: (data) => packets.push(JSON.parse(data)) };
  const factory = vm.runInNewContext(`${channelFactory}\nmakeImageClipboard`, {
    performance: { now: () => now }, setTimeout, clearTimeout, crypto: webcrypto, btoa
  });
  const clipboard = factory({
    channel, allowed: () => allowed, read: async () => ({ png: png.toString('base64'), width, height }),
    write: async () => true, cancelPrompt: async () => {}, onChange: (value) => { available = value; },
    onStatus: (message) => statuses.push(message)
  });
  return {
    clipboard, packets, statuses, available: () => available,
    route(value) { allowed = value; clipboard.refresh(); },
    tick(ms) { now += ms; clipboard.refresh(); },
    receive(packet) { channel.onmessage({ data: JSON.stringify(packet) }); }
  };
}

test('image hello retries after an early loss and reopens on one-sided route recovery', () => {
  const sender = imageChannel();
  const peer = imageChannel();
  const hello = { type: 'image-hello', version: 1 };
  const ack = { ...hello, ack: true };
  sender.route(true);
  assert.deepEqual(sender.packets, [hello]);
  peer.receive(sender.packets.shift());
  assert.deepEqual(peer.packets, []);
  sender.tick(1000);
  assert.deepEqual(sender.packets, [hello]);

  peer.route(true);
  sender.receive(peer.packets.shift());
  assert.equal(sender.available(), true);
  assert.deepEqual(sender.packets, [hello, ack]);
  sender.packets.shift();
  peer.receive(sender.packets.shift());
  assert.equal(peer.available(), true);
  assert.deepEqual(peer.packets, []);

  sender.route(false);
  sender.receive(ack);
  assert.equal(sender.available(), false);
  sender.route(true);
  assert.deepEqual(sender.packets, [hello]);
  peer.receive(sender.packets.shift());
  assert.deepEqual(peer.packets, [ack]);
  sender.receive(peer.packets.shift());
  assert.equal(sender.available(), true);
  assert.deepEqual(sender.packets, []);
});

test('image sender ignores early success until the full payload has been queued', async () => {
  const sender = imageChannel();
  sender.route(true);
  sender.receive({ type: 'image-hello', version: 1, ack: true });
  await sender.clipboard.sendFromClipboard();
  const offer = sender.packets.at(-1);
  assert.equal(offer.type, 'image-offer');
  const result = { type: 'image-result', id: offer.id, ok: true };
  sender.receive(result);
  assert.match(sender.statuses.at(-1), /等待对端确认/);
  sender.receive({ type: 'image-ready', id: offer.id });
  assert.equal(sender.packets.at(-1).type, 'image-chunk');
  sender.receive(result);
  assert.equal(sender.statuses.at(-1), '对端已复制图片。');
});

function fixture(overrides = {}, role = 'controller') {
  const events = [];
  const session = { id: 'session', role };
  let active = session;
  const controller = createClipboardImages({
    clipboard: {
      readImage() { events.push('read'); return image; },
      writeImage(value) { assert.equal(value, image); events.push('write'); }
    },
    nativeImage: {
      createFromBuffer(bytes) { assert.deepEqual(bytes, png); events.push('decode'); return image; }
    },
    authorizedSession: (id) => id === active?.id ? active : undefined,
    async suspendInput() { events.push('suspend'); return true; },
    async confirmSend() { events.push('confirm-send'); return true; },
    async confirmReceive(size) { assert.equal(size.width, width); assert.equal(size.height, height); events.push('confirm'); return true; },
    ...overrides
  });
  return { controller, events, session, changeSession: (value) => { active = value; } };
}

test('clipboard image reads are session-bound and return canonical PNG bytes', async () => {
  const { controller, events } = fixture();
  assert.equal(await controller.read('other'), null);
  assert.deepEqual(events, []);
  assert.deepEqual(await controller.read('session'), { png: png.toString('base64'), width, height });
  assert.deepEqual(events, ['read']);
  const native = { ...image, getSize: () => ({ width: 2048, height: 2048 }), toPNG: () => assert.fail('encode oversized image') };
  assert.equal(await fixture({ clipboard: { readImage: () => native } }).controller.read('session'), null);
});

test('host reading suspends the injected input path and reads only after local send confirmation', async () => {
  let reply;
  const { controller, events } = fixture({
    confirmSend: () => new Promise((resolve) => { reply = resolve; })
  }, 'host');
  const sending = controller.read('session');
  await Promise.resolve();
  assert.equal(controller.prompting(), true);
  assert.deepEqual(events, ['suspend']);
  assert.equal(await controller.read('session'), null);
  assert.equal(await controller.write('session', png.toString('base64')), false);
  assert.equal(controller.cancel('session', 'receive'), false);
  reply(true);
  assert.deepEqual(await sending, { png: png.toString('base64'), width, height });
  assert.deepEqual(events, ['suspend', 'read']);
  assert.equal(controller.prompting(), false);
});

test('host sends never read the clipboard if the local prompt is declined or canceled', async () => {
  for (const canceled of [false, true]) {
    let reply;
    let signal;
    const { controller, events } = fixture({
      confirmSend: (options) => new Promise((resolve) => { reply = resolve; signal = options; })
    }, 'host');
    const sending = controller.read('session');
    await Promise.resolve();
    if (canceled) {
      assert.equal(controller.cancel('session', 'send'), true);
      assert.equal(signal.aborted, true);
    }
    reply(canceled);
    assert.equal(await sending, null);
    assert.deepEqual(events, ['suspend']);
    assert.equal(controller.prompting(), false);
  }
});

test('malformed, oversized, animated and noncanonical data never reaches native image decoder or consent', async () => {
  const oversize = Buffer.from(png);
  oversize.writeUInt32BE(2049, 16);
  const oversizedArea = Buffer.from(png);
  oversizedArea.writeUInt32BE(2048, 16);
  oversizedArea.writeUInt32BE(2048, 20);
  const animation = Buffer.concat([png.subarray(0, 33), Buffer.from('000000086163544c000000020000000000000000', 'hex'), png.subarray(33)]);
  const oversizedBytes = Buffer.alloc(2 * 1024 ** 2 + 1).toString('base64');
  const trailing = Buffer.concat([png, Buffer.of(0)]).toString('base64');
  for (const invalid of [null, '', 'AAAA', 'AAAA'.repeat(700_000), oversizedBytes, trailing, png.subarray(0, 33).toString('base64'),
    oversize.toString('base64'), oversizedArea.toString('base64'), animation.toString('base64'), png.toString('base64') + '\n']) {
    const { controller, events } = fixture();
    assert.equal(await controller.write('session', invalid), false);
    assert.deepEqual(events, []);
  }
  assert.equal(await fixture().controller.write('unpaired', png.toString('base64')), false);
});

test('decoder errors and changed dimensions fail before input suspension or consent', async () => {
  for (const createFromBuffer of [() => { throw Error('invalid PNG'); },
    () => ({ ...image, getSize: () => ({ width: width + 1, height }) }), () => ({ isEmpty: () => true })]) {
    const { controller, events } = fixture({ nativeImage: { createFromBuffer } });
    assert.equal(await controller.write('session', png.toString('base64')), false);
    assert.deepEqual(events, []);
  }
});

test('one local confirmation is required and pending consent blocks a second image', async () => {
  let resolveConfirm;
  const { controller, events } = fixture({ confirmReceive: () => new Promise((resolve) => { resolveConfirm = resolve; }) });
  const pending = controller.write('session', png.toString('base64'));
  await Promise.resolve();
  assert.equal(controller.prompting(), true);
  assert.equal(await controller.write('session', png.toString('base64')), false);
  assert.deepEqual(events, ['decode', 'suspend']);
  resolveConfirm(true);
  assert.equal(await pending, true);
  assert.equal(controller.prompting(), false);
  assert.deepEqual(events, ['decode', 'suspend', 'write']);
  assert.equal(await controller.write('session', png.toString('base64')), false);
});

test('rejected, canceled or stale confirmation cannot change the clipboard', async () => {
  for (const outcome of ['decline', 'abort', 'new-session']) {
    let reply;
    let signal;
    const { controller, events, changeSession } = fixture({
      confirmReceive: (_, options) => new Promise((resolve) => { reply = resolve; signal = options; })
    });
    const pending = controller.write('session', png.toString('base64'));
    await Promise.resolve();
    if (outcome === 'abort') {
      assert.equal(controller.cancel('other'), false);
      assert.equal(controller.cancel('session'), true);
      assert.equal(signal.aborted, true);
      assert.equal(controller.prompting(), true);
    }
    if (outcome === 'new-session') changeSession({ id: 'session' });
    reply(outcome !== 'decline');
    assert.equal(await pending, false);
    assert.equal(controller.prompting(), false);
    assert.deepEqual(events, ['decode', 'suspend']);
  }
});

test('input must be drained before the native consent prompt opens', async () => {
  const { controller, events } = fixture({ suspendInput: async () => false });
  assert.equal(await controller.write('session', png.toString('base64')), false);
  assert.deepEqual(events, ['decode']);
});

test('PNG-shaped decode failures are rate limited even without a pending prompt', async () => {
  let decodes = 0;
  const { controller, events } = fixture({ nativeImage: { createFromBuffer() {
    decodes++;
    return { isEmpty: () => true };
  } } });
  assert.equal(await controller.write('session', png.toString('base64')), false);
  assert.equal(await controller.write('session', png.toString('base64')), false);
  assert.equal(decodes, 1);
  assert.deepEqual(events, []);
});

test('main IPC drains earlier injected commands and blocks keyboard and trackpad during native consent', async () => {
  const appPath = path.join(__dirname, '../app');
  const filename = path.join(appPath, 'main.js');
  const vmScript = new vm.Script(fs.readFileSync(filename, 'utf8') + `
    win = fixture.win;
    ready = true;
    allowHosting = true;
    active = { id: 'session', role: 'host', authorized: true, permission: ['clipboard', 'input'], screen: 'fixture' };
    fixture.url = DISPLAY_URI;
    bindIpc();
  `, { filename });
  const ipc = new Map();
  const calls = [];
  const helper = new EventEmitter();
  helper.stdin = new EventEmitter();
  helper.stdin.writable = true;
  helper.stdin.writableLength = 0;
  helper.stdin.write = (command) => calls.push(command);
  helper.stdin.end = (command) => calls.push(command);
  const app = {
    commandLine: { getSwitchValue: () => '', appendSwitch() {} }, requestSingleInstanceLock: () => true,
    whenReady: () => new Promise(() => {}), on() {}
  };
  let reply;
  const electron = {
    app, clipboard: { readImage() { calls.push('read'); return image; } },
    protocol: { registerSchemesAsPrivileged() {} },
    ipcMain: { handle: (channel, fn) => ipc.set(channel, fn) },
    dialog: { showMessageBox: (_parent, options) => new Promise((resolve) => {
      calls.push(options.title);
      reply = resolve;
    }) }
  };
  const mock = { win: { webContents: { mainFrame: {} }, isDestroyed: () => false } };
  vmScript.runInNewContext({
    require(name) {
      if (name === 'electron') return electron;
      if (name === 'node:child_process') return { spawn: () => helper };
      if (name === './file-transfer') return { FileTransfer: class {} };
      if (name === 'ws') return {};
      return name.startsWith('.') ? require(path.resolve(appPath, name)) : require(name);
    },
    __dirname: appPath, fixture: mock, process: { platform: 'win32', env: {} }, Buffer, AbortSignal, setTimeout, clearTimeout
  });
  const sender = mock.win.webContents;
  sender.mainFrame.url = mock.url;
  const request = (channel, data) => ipc.get(channel)({ sender, senderFrame: sender.mainFrame }, { id: 'session', ...data });

  const input = { event: { type: 'key', code: 'Enter', down: true } };
  assert.equal(request('remote:input', input), true);
  const outgoing = request('remote:clipboard-image-read');
  assert.deepEqual(calls, ['key|Enter|1\n', 'release\n']);
  assert.equal(request('remote:input', input), false);
  helper.emit('close');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ['key|Enter|1\n', 'release\n', '确认发送剪贴板图片']);
  assert.equal(request('remote:input', input), false);
  assert.equal(request('remote:input-trackpad', { display: 'fixture', moves: [[1, 1]] }), false);
  assert.equal(request('remote:clipboard-image-cancel', { purpose: 'send' }), true);
  reply({ response: 1 });
  assert.equal(await outgoing, null);
  assert.deepEqual(calls, ['key|Enter|1\n', 'release\n', '确认发送剪贴板图片']);
});
