'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createRemoteFolderBrowser, verifyRemoteFolder, readRemoteFolderConfig, publicRemoteFolderConfig } = require('../app/remote-folder-storage');

test('directory setup and per-room pages reject links, invalid names, and stale file identities', { skip: process.platform !== 'win32' }, async (t) => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'uu-remote-folder-'));
  const root = path.join(fixture, 'approved');
  const outside = path.join(fixture, 'private');
  await fs.mkdir(root);
  await fs.mkdir(outside);
  const direct = path.join(root, 'readme.txt');
  const link = path.join(root, 'external');
  const fakeRoot = path.join(fixture, 'alias');
  t.after(async () => {
    for (const junction of [link, fakeRoot, path.join(fixture, 'old-root', 'external')]) await fs.rmdir(junction).catch(() => {});
    await fs.rm(fixture, { recursive: true, force: true, maxRetries: 12, retryDelay: 80 });
  });
  await fs.writeFile(direct, 'approved content');
  await fs.mkdir(path.join(root, 'subfolder'));
  await fs.writeFile(path.join(root, 'subfolder', 'existing.txt'), 'keep');
  await fs.writeFile(path.join(outside, 'private.txt'), 'private content');
  await fs.symlink(outside, link, 'junction');
  await fs.symlink(root, fakeRoot, 'junction');
  await fs.link(path.join(outside, 'private.txt'), path.join(root, 'hard.txt'));
  await Promise.all(Array.from({ length: 63 }, (_, index) => fs.writeFile(path.join(root, `photo-${index}.jpg`), 'jpg')));

  const helper = path.join(__dirname, '../build/RemoteInput.exe');
  const guard = new AbortController();
  const config = await verifyRemoteFolder(helper, root, guard.signal);
  assert.deepEqual(publicRemoteFolderConfig(config), { configured: true, label: 'approved' });
  assert.equal(readRemoteFolderConfig({ ...config, path: '\\\\?\\' + config.path }), null);
  await assert.rejects(verifyRemoteFolder(helper, fakeRoot, guard.signal));
  const rooms = new AbortController();
  const first = createRemoteFolderBrowser(config, helper, rooms.signal);
  const second = createRemoteFolderBrowser(config, helper, guard.signal);
  assert.equal(await first.list('..', 'all', 0), null);
  assert.equal(await first.list('', 'constructor', 0), null);

  const p1 = await first.list('', 'photos', 0);
  const p2 = await first.list('', 'photos', p1.nextOffset);
  assert.equal(p1.entries.length, 60);
  assert.equal(p1.nextOffset, 60);
  assert.equal(p2.entries.length, 4);
  assert.equal(p2.nextOffset, null);
  assert.deepEqual(p1, await first.list('', 'photos', 0));
  assert.equal(new Set([...p1.entries, ...p2.entries].map(({ id }) => id)).size, 64);
  const subfolder = p1.entries.find(({ name }) => name === 'subfolder');
  const inside = await first.list(subfolder.id, 'all', 0);
  await fs.writeFile(path.join(root, 'refresh.jpg'), 'new');
  const refresh = await first.list('', 'photos', 0);
  assert.equal(refresh.entries.find(({ name }) => name === 'subfolder').id, subfolder.id);
  assert.deepEqual(await first.list(subfolder.id, 'all', 0), inside);
  assert.equal((await first.list('', 'photos', refresh.nextOffset)).entries.some(({ name }) => name === 'refresh.jpg'), true);

  const all2 = await first.list('', 'all', 60);
  assert.equal(all2.entries.some(({ name }) => ['external', 'hard.txt'].includes(name)), false);
  const file = all2.entries.find(({ name }) => name === 'readme.txt');
  assert.match(file.id, /^[a-f0-9]{32}$/);
  assert.deepEqual(Object.keys(file).sort(), ['id', 'kind', 'name', 'size']);
  assert.equal(await second.open(file.id), null);
  const opened = await first.open(file.id);
  try {
    const content = await opened.handle.readFile();
    assert.equal(createHash('sha256').update(content).digest('hex'), createHash('sha256').update('approved content').digest('hex'));
  } finally {
    await opened.handle.close();
  }
  await fs.rename(direct, path.join(root, 'old.txt'));
  await fs.writeFile(direct, 'replacement');
  await assert.rejects(first.open(file.id));
  await first.list('', 'all', 0);
  assert.equal(await first.open(file.id), null);
  rooms.abort();
  await assert.rejects(first.list('', 'all', 0));
  await fs.rename(root, path.join(fixture, 'old-root'));
  await fs.mkdir(root);
  await assert.rejects(second.list('', 'all', 0));
});
