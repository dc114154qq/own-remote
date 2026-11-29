'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setImmediate } = require('node:timers/promises');
const vm = require('node:vm');
const { validateFolderManifest } = require('../app/folder-manifest');

const appDir = path.resolve(__dirname, '../app');
const folderId = 'F'.repeat(22);
const session = 'local-approved';
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const directoryEntry = (...parts) => ({ type: 'dir', parts });
const fileEntry = (parts, content) => ({ type: 'file', parts, size: Buffer.byteLength(content), sha256: hash(content) });
const folder = (entries, name = '资料') => ({ id: folderId, name, entries });

async function workspace(t) {
  const parent = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(parent, 'uu-folder-test-'));
  t.after(async () => {
    const resolved = await fs.realpath(root);
    assert.equal(resolved, root);
    assert.equal(path.dirname(resolved), parent);
    assert.match(path.basename(resolved), /^uu-folder-test-/);
    await fs.rm(resolved, { recursive: true });
  });
  return root;
}

async function transfer(pick) {
  const file = path.join(appDir, 'file-transfer.js');
  const script = await fs.readFile(file, 'utf8');
  const module = { exports: {} };
  const calls = [];
  vm.runInNewContext(script, {
    require: (name) => name === 'electron' ? {
      app: { getPath: () => os.tmpdir() },
      dialog: { showOpenDialog(_parent, options) { calls.push(options.title); return pick(); } }
    } : require(name.startsWith('.') ? path.join(appDir, name) : name),
    module, Buffer, AbortController
  }, { filename: file });
  const instance = new module.exports.FileTransfer(() => ({}), (id) => id === session);
  return { instance, calls };
}

const picked = (filename) => ({ canceled: false, filePaths: [filename] });

test('manifest rejects unsafe components, missing parents, collisions, and over-budget paths', () => {
  assert.deepEqual(validateFolderManifest(folder([directoryEntry('空目录'), fileEntry(['测试.txt'], '')])),
    folder([directoryEntry('空目录'), fileEntry(['测试.txt'], '')]));
  for (const name of ['..', '..\\outside', 'C:secret', 'write.txt:stream', 'CON .txt', 'lpt².txt', 'CONOUT$', 'bad.', '\u0085edge', 'edge\ufeff', 'e\u0301', '\ud800']) {
    assert.equal(validateFolderManifest(folder([directoryEntry(name)])), null, name);
  }
  assert.equal(validateFolderManifest(folder([directoryEntry('Data'), directoryEntry('data')])), null);
  assert.equal(validateFolderManifest(folder([directoryEntry('Data'), fileEntry(['data', 'inner.txt'], '')])), null);
  assert.equal(validateFolderManifest(folder([fileEntry(['missing', 'inner.txt'], '')])), null);
  assert.equal(validateFolderManifest(folder([directoryEntry('a'.repeat(128))], 'b'.repeat(128))), null);
  assert.equal(validateFolderManifest(folder([directoryEntry(...Array(13).fill('x'))])), null);
  assert.equal(validateFolderManifest(folder([directoryEntry(...Array.from({ length: 1 }))])), null);
  assert.equal(validateFolderManifest(folder(Array.from({ length: 513 }, (_, i) => directoryEntry(`dir-${i}`)))), null);
  assert.equal(validateFolderManifest(folder(Array.from({ length: 400 }, (_, i) => directoryEntry(`dir-${i}-${'字'.repeat(116)}`)))), null);
});

test('one chooser per side transfers nested files and empty directories with exact contents', async (t) => {
  const root = await workspace(t);
  const source = path.join(root, '资料');
  const destination = path.join(root, 'destination');
  await fs.mkdir(source);
  await fs.mkdir(destination);
  for (const name of ['一', '二', '空目录']) await fs.mkdir(path.join(source, name));
  await fs.writeFile(path.join(source, '一', '同名.txt'), 'One');
  await fs.writeFile(path.join(source, '二', '同名.txt'), 'Two');
  await fs.writeFile(path.join(source, '二', '空文件'), '');
  const sender = await transfer(() => picked(source));
  const receiver = await transfer(() => picked(destination));
  const manifest = await sender.instance.chooseFolder(session);
  assert.equal(manifest.name, '资料');
  assert.equal(manifest.entries.length, 6);
  assert.ok(!JSON.stringify(manifest).includes(root));
  assert.deepEqual(await fs.readdir(destination), []);
  assert.equal(await receiver.instance.receiveFolder(session, manifest), true);
  assert.equal(receiver.instance.finishFolder(session, 'receive', manifest.id), false);
  const files = manifest.entries.flatMap((entry, index) => entry.type === 'file' ? [index] : []);
  assert.equal(await sender.instance.openFolderFile(session, manifest.id, files[1]), null);
  for (const index of files) {
    const entry = manifest.entries[index];
    const file = await sender.instance.openFolderFile(session, manifest.id, index);
    assert.equal(file.name, entry.parts.at(-1));
    assert.equal(file.sha256, entry.sha256);
    assert.equal(await receiver.instance.receiveFolderFile(session, manifest.id, index, { ...file, name: 'wrong' }), null);
    assert.equal((await receiver.instance.receiveFolderFile(session, manifest.id, index, file)).offset, 0);
    if (file.size) {
      const bytes = await sender.instance.read(session, file.id, 0);
      await receiver.instance.write(session, file.id, 0, bytes);
    }
    await receiver.instance.finish(session, file.id);
    await sender.instance.close(session, 'send', file.id);
    assert.equal(await fs.readFile(path.join(destination, manifest.name, ...entry.parts), 'utf8'),
      await fs.readFile(path.join(source, ...entry.parts), 'utf8'));
  }
  assert.equal(sender.instance.finishFolder(session, 'send', manifest.id), true);
  assert.equal(receiver.instance.finishFolder(session, 'receive', manifest.id), true);
  assert.deepEqual(await fs.readdir(path.join(destination, manifest.name, '空目录')), []);
  assert.equal(sender.calls.length, 1);
  assert.equal(receiver.calls.length, 1);
});

test('aborting a folder keeps committed files and removes just the unfinished partial', async (t) => {
  const root = await workspace(t);
  const receiver = await transfer(() => picked(root));
  const manifest = folder([fileEntry(['first.txt'], 'First'), fileEntry(['second.txt'], 'Second')]);
  assert.equal(await receiver.instance.receiveFolder(session, manifest), true);
  const first = { id: '1'.repeat(22), name: 'first.txt', ...manifest.entries[0] };
  const second = { id: '2'.repeat(22), name: 'second.txt', ...manifest.entries[1] };
  await receiver.instance.receiveFolderFile(session, folderId, 0, first);
  await receiver.instance.write(session, first.id, 0, Buffer.from('First').toString('base64'));
  await receiver.instance.finish(session, first.id);
  await receiver.instance.receiveFolderFile(session, folderId, 1, second);
  await receiver.instance.write(session, second.id, 0, Buffer.from('Sec').toString('base64'));
  await receiver.instance.closeFolder(session, 'receive', folderId);
  assert.equal(receiver.instance.finishFolder(session, 'receive', folderId), false);
  assert.deepEqual(await fs.readdir(path.join(root, manifest.name)), ['first.txt']);
  assert.equal(await fs.readFile(path.join(root, manifest.name, 'first.txt'), 'utf8'), 'First');
  await assert.rejects(receiver.instance.receiveFolder(session, manifest), /已有同名/);
});

test('a replaced directory cannot redirect a received file or a selected source tree', async (t) => {
  const root = await workspace(t);
  const outside = path.join(root, 'outside');
  const sibling = path.join(root, '资料', '目录');
  await fs.mkdir(outside);
  const selected = await transfer(() => picked(root));
  const manifest = folder([directoryEntry('目录'), fileEntry(['目录', 'untrusted.txt'], 'x')]);
  assert.equal(await selected.instance.receiveFolder(session, manifest), true);
  await fs.rmdir(sibling);
  await fs.symlink(outside, sibling, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const file = { id: '2'.repeat(22), name: 'untrusted.txt', ...manifest.entries[1] };
    await assert.rejects(selected.instance.receiveFolderFile(session, folderId, 1, file), /重解析点|文件夹在传输期间发生变化/);
    const sender = await transfer(() => picked(path.dirname(sibling)));
    await assert.rejects(sender.instance.chooseFolder(session), /重解析点/);
    assert.deepEqual(await fs.readdir(outside), []);
  } finally {
    await fs.unlink(sibling);
  }
});

test('closing a chooser invalidates both a late receive decision and a source selected later', async (t) => {
  const root = await workspace(t);
  let decide;
  const selected = await transfer(() => new Promise((resolve) => { decide = resolve; }));
  const waitingReceive = selected.instance.receiveFolder(session, folder([]));
  await selected.instance.closeFolder(session, 'receive', folderId);
  decide(picked(root));
  assert.equal(await waitingReceive, false);
  assert.deepEqual(await fs.readdir(root), []);
  const waitingSend = selected.instance.chooseFolder(session);
  await selected.instance.closeFolder(session, 'send');
  decide(picked(root));
  assert.equal(await waitingSend, null);
});

test('editing a selected file before its turn aborts the source instead of offering stale bytes', async (t) => {
  const root = await workspace(t);
  const source = path.join(root, 'file.txt');
  await fs.writeFile(source, 'approved');
  const sender = await transfer(() => picked(root));
  const manifest = await sender.instance.chooseFolder(session);
  await fs.writeFile(source, 'changed afterwards');
  await assert.rejects(sender.instance.openFolderFile(session, manifest.id, 0), /源文件在选择后发生变化/);
  await sender.instance.closeFolder(session, 'send', manifest.id);
});

test('main IPC drains held input and keeps it blocked through cancellation of a native folder picker', async (t) => {
  const root = await workspace(t);
  const bindings = new Map();
  const operations = [];
  const helper = new EventEmitter();
  helper.stdin = new EventEmitter();
  helper.stdin.writable = true;
  helper.stdin.writableLength = 0;
  helper.stdin.write = helper.stdin.end = (value) => operations.push(value);
  let decide;
  const electron = {
    protocol: { registerSchemesAsPrivileged() {} },
    app: { commandLine: { getSwitchValue: () => '', appendSwitch() {} }, requestSingleInstanceLock: () => true,
      whenReady: () => new Promise(() => {}), on() {}, getPath: () => root },
    ipcMain: { handle(channel, callback) { bindings.set(channel, callback); } },
    dialog: { showOpenDialog(_win, options) {
      operations.push(options.title);
      return new Promise((resolve) => { decide = resolve; });
    } }
  };
  const fixture = { win: { webContents: { mainFrame: {} }, isDestroyed: () => false }, session };
  const loader = (name) => {
    if (name === 'electron') return electron;
    if (name === 'ws') return {};
    if (name === 'node:child_process') return { spawn: () => helper };
    return require(name.startsWith('.') ? path.join(appDir, name) : name);
  };
  const file = await fs.readFile(path.join(appDir, 'file-transfer.js'), 'utf8');
  const module = { exports: {} };
  vm.runInNewContext(file, { require: loader, module, Buffer, AbortController });
  const main = await fs.readFile(path.join(appDir, 'main.js'), 'utf8');
  vm.runInNewContext(main + `
    win = fixture.win;
    ready = allowHosting = true;
    profile = { origin: 'https://fixture.test', id: 'local' };
    active = { id: fixture.session, peer: 'peer', role: 'host', authorized: true, permission: ['files', 'input'], screen: 'fixture' };
    fixture.url = DISPLAY_URI;
    bindIpc();
  `, {
    require: (name) => name === './file-transfer' ? module.exports : loader(name),
    __dirname: appDir, fixture, process: { platform: 'win32', env: {} }, Buffer, setTimeout, clearTimeout
  });
  const sender = fixture.win.webContents;
  sender.mainFrame.url = fixture.url;
  const invoke = (channel, value) => bindings.get(channel)({ sender, senderFrame: sender.mainFrame }, value);
  const press = () => invoke('remote:input', { id: session, event: { type: 'key', code: 'Enter', down: true } });
  assert.equal(press(), true);
  const approval = invoke('file:receive-folder', { session, manifest: folder([]) });
  assert.deepEqual(operations, ['key|Enter|1\n', 'release\n']);
  assert.equal(press(), false);
  helper.emit('close');
  await setImmediate();
  assert.equal(operations.at(-1), '选择「资料」的保存位置（0 项）');
  assert.equal(press(), false);
  assert.equal(invoke('remote:input-trackpad', { id: session, display: 'fixture', moves: [[1, 1]] }), false);
  await invoke('file:close-folder', { session, direction: 'receive', id: folderId });
  assert.equal(press(), false);
  decide(picked(root));
  assert.equal(await approval, false);
  assert.deepEqual(await fs.readdir(root), []);
  assert.equal(press(), true);
});
