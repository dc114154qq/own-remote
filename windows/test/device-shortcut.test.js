'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { parseShortcutArguments, shortcutArgument, shortcutFilename, writeDeviceShortcut } = require('../app/device-shortcut');

const descriptor = { peer: Buffer.alloc(32, 23).toString('base64url'), origin: 'https://uu.example.test:9443' };

test('shortcut arguments admit one canonical peer and origin only', () => {
  const argument = shortcutArgument(descriptor);
  assert.deepEqual(parseShortcutArguments(['--some-other-switch', argument]), descriptor);
  assert.equal(parseShortcutArguments([argument, argument]), null);
  assert.equal(parseShortcutArguments([argument + '.unexpected']), null);
  assert.equal(parseShortcutArguments([argument + '==']), null);
  assert.equal(parseShortcutArguments([argument.replace(descriptor.peer, descriptor.peer.slice(0, -1) + 'x')]), null);
  for (const origin of ['https://UU.example.test', 'https://uu.example.test/path', 'https://u@uu.example.test', 'file:///tmp/index.html']) {
    assert.equal(parseShortcutArguments([shortcutArgument({ ...descriptor, origin })]), null);
  }
  assert.equal(parseShortcutArguments(Array(65).fill(argument)), null);
});

test('shortcut display name stays a Windows filename', () => {
  assert.equal(shortcutFilename('有界/a\\b<>\0.c... '), 'UU 远程 - 有界 a b   .c.lnk');
  assert.equal(shortcutFilename('.*'), 'UU 远程.lnk');
});

test('shortcut save creates only one destination and preserves existing files', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'uu-device-shortcut-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'device.lnk');
  const target = path.join(directory, 'UU Remote.exe');
  const write = (staged, operation, details) => {
    assert.equal(operation, 'create');
    assert.equal(details.target, target);
    assert.equal(details.cwd, directory);
    assert.deepEqual(parseShortcutArguments([details.args]), descriptor);
    return false;
  };
  await assert.rejects(writeDeviceShortcut(filename, target, descriptor, write), /无法创建/);
  assert.deepEqual(await fs.readdir(directory), []);
  await fs.writeFile(filename, 'existing');
  const writeWithFile = (staged, ...rest) => {
    write(staged, ...rest);
    require('node:fs').writeFileSync(staged, 'link');
    return true;
  };
  await assert.rejects(writeDeviceShortcut(filename, target, descriptor, writeWithFile), /已存在/);
  assert.equal(await fs.readFile(filename, 'utf8'), 'existing');
  await fs.unlink(filename);
  const saves = await Promise.allSettled(Array.from({ length: 2 }, () => writeDeviceShortcut(filename, target, descriptor, writeWithFile)));
  assert.equal(saves.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(await fs.readFile(filename, 'utf8'), 'link');
  assert.deepEqual(await fs.readdir(directory), ['device.lnk']);
});
