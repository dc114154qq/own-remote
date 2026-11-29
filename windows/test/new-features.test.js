'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createDiskMountProvider, normalizeRelPath } = require('../app/disk-mount-provider');
const { createTcpMapSession, createTcpMapping, readTcpMappings, normalizeTargetHost } = require('../app/tcp-mapping');
const { parseGamepadFrame, isNewGamepadSequence } = require('../app/gamepad');
const { validVirtualMonitorSpec, canAddVirtualMonitor } = require('../app/virtual-display');
const { verifiedQuality, usesAutoQuality } = require('../app/video-quality');
const { tuneVideoSdp } = require('../app/sdp-tuning');
const { defaultLocalShortcuts, validateLocalShortcuts, readLocalShortcuts } = require('../app/local-shortcuts');

async function makeTempDir(t, prefix) {
  const parent = await fsp.realpath(os.tmpdir());
  const dir = await fsp.mkdtemp(path.join(parent, prefix));
  t.after(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test('disk-mount-provider enforces path confinement, read-only guards, symlink blocking and read/write ops', async (t) => {
  const root = await makeTempDir(t, 'uu-disk-mount-');
  const outside = await makeTempDir(t, 'uu-disk-outside-');
  await fsp.writeFile(path.join(root, 'hello.txt'), 'Hello Dokan!');
  await fsp.writeFile(path.join(outside, 'secret.txt'), 'TOP_SECRET');
  const linkPath = path.join(root, 'escape');
  await fsp.symlink(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir');

  assert.equal(normalizeRelPath('..'), null);
  assert.equal(normalizeRelPath('a/../b'), null);
  assert.equal(normalizeRelPath('file.txt:ads'), null);
  assert.equal(normalizeRelPath('a\0b'), null);
  assert.equal(normalizeRelPath('/dir/sub/'), path.join('dir', 'sub'));

  const ro = createDiskMountProvider({ rootPath: root, readOnly: true });
  assert.equal(ro.handle('stat', { path: '../secret.txt' }).error, 'EINVAL');
  assert.equal(ro.handle('stat', { path: 'escape' }).error, 'EACCES');
  assert.equal(ro.handle('stat', { path: 'escape/secret.txt' }).error, 'EACCES');
  assert.equal(ro.handle('mkdir', { path: 'newdir' }).error, 'EROFS');
  assert.equal(ro.handle('unlink', { path: 'hello.txt' }).error, 'EROFS');
  assert.equal(ro.handle('open', { path: 'hello.txt', write: true }).error, 'EROFS');

  const listing = ro.handle('readdir', { path: '' });
  assert.ok(listing.result);
  assert.deepEqual(listing.result.entries.map((e) => e.name), ['hello.txt']);

  const opened = ro.handle('open', { path: 'hello.txt' });
  assert.ok(opened.result.handle);
  const chunk = ro.handle('read', { handle: opened.result.handle, offset: 0, length: 64 });
  assert.equal(Buffer.from(chunk.result.dataB64, 'base64').toString('utf8'), 'Hello Dokan!');
  assert.equal(ro.handle('close', { handle: opened.result.handle }).result.ok, true);
  assert.ok(ro.handle('statfs').result.totalBytes >= 0);
  ro.close();
  assert.equal(ro.handle('stat', { path: 'hello.txt' }).error, 'EBADF');

  const rw = createDiskMountProvider({ rootPath: root, readOnly: false });
  assert.equal(rw.handle('mkdir', { path: 'docs' }).result.ok, true);
  const wf = rw.handle('open', { path: 'docs/note.txt', write: true, create: true, truncate: true });
  assert.ok(wf.result.handle);
  const payload = Buffer.from('WriteCheck-0.2.40');
  assert.equal(rw.handle('write', { handle: wf.result.handle, offset: 0, dataB64: payload.toString('base64') }).result.written, payload.length);
  assert.equal(rw.handle('truncate', { handle: wf.result.handle, size: 10 }).result.ok, true);
  assert.equal(rw.handle('flush', { handle: wf.result.handle }).result.ok, true);
  assert.equal(rw.handle('close', { handle: wf.result.handle }).result.ok, true);
  assert.equal(fs.readFileSync(path.join(root, 'docs', 'note.txt'), 'utf8'), 'WriteCheck');
  assert.equal(rw.handle('rename', { from: 'docs/note.txt', to: 'docs/renamed.txt', replace: false }).result.ok, true);
  assert.equal(rw.handle('unlink', { path: 'docs/renamed.txt' }).result.ok, true);
  assert.equal(rw.handle('rmdir', { path: 'docs' }).result.ok, true);
  rw.close();
});

test('tcp-mapping forwards loopback TCP traffic end-to-end across host and controller sessions', async (t) => {
  const echoServer = net.createServer((socket) => {
    socket.on('data', (chunk) => socket.write(Buffer.concat([Buffer.from('ECHO:'), chunk])));
    socket.on('end', () => socket.end());
  });
  await new Promise((resolve) => echoServer.listen({ host: '127.0.0.1', port: 0 }, resolve));
  t.after(() => echoServer.close());
  const echoPort = echoServer.address().port;

  const entry = createTcpMapping({ name: 'Echo Service', port: echoPort }, []);
  assert.ok(entry);
  assert.deepEqual(readTcpMappings([entry], true), [{ id: entry.id, name: 'Echo Service' }]);

  let hostSession;
  let controllerSession;
  const hostQueue = [];
  const controllerQueue = [];
  const deliver = (targetFn, text) => queueMicrotask(() => targetFn(text));

  hostSession = createTcpMapSession({
    role: 'host',
    allowed: () => true,
    mappings: () => [entry],
    send: (text) => { hostQueue.push(text); deliver((msg) => controllerSession.receive(msg), text); },
    changed: () => {},
    failed: () => assert.fail('host tcp-map failed unexpectedly')
  });
  controllerSession = createTcpMapSession({
    role: 'controller',
    allowed: () => true,
    mappings: () => [],
    send: (text) => { controllerQueue.push(text); deliver((msg) => hostSession.receive(msg), text); },
    changed: () => {},
    failed: () => assert.fail('controller tcp-map failed unexpectedly')
  });
  t.after(() => { controllerSession.close(); hostSession.close(); });

  controllerSession.refresh();
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(controllerSession.state().entries, [{ id: entry.id, name: 'Echo Service' }]);

  const localPort = await controllerSession.listen(entry.id, 0);
  assert.ok(Number.isInteger(localPort) && localPort > 0);

  const response = await new Promise((resolve, reject) => {
    const client = net.createConnection({ host: '127.0.0.1', port: localPort });
    const chunks = [];
    client.once('error', reject);
    client.on('data', (chunk) => chunks.push(chunk));
    client.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    client.end('ping-tcp-map');
  });
  assert.equal(response, 'ECHO:ping-tcp-map');
});

test('gamepad frame decoder parses 18-byte LE packets and rejects malformed buffers', () => {
  const buf = Buffer.alloc(18);
  buf.writeUInt32LE(42, 0);
  buf.writeUInt8(1, 4);
  buf.writeUInt8(1, 5);
  buf.writeUInt16LE(0x1001, 6);
  buf.writeUInt8(128, 8);
  buf.writeUInt8(255, 9);
  buf.writeInt16LE(-32768, 10);
  buf.writeInt16LE(32767, 12);
  buf.writeInt16LE(-1234, 14);
  buf.writeInt16LE(5678, 16);

  assert.deepEqual(parseGamepadFrame(buf), {
    seq: 42, slot: 1, flags: 1, buttons: 0x1001,
    lt: 128, rt: 255, lx: -32768, ly: 32767, rx: -1234, ry: 5678
  });
  assert.equal(parseGamepadFrame(Buffer.alloc(17)), null);
  assert.equal(parseGamepadFrame('not-a-buffer'), null);
});

test('a reliable gamepad release fences delayed presses across sequence wrap', () => {
  assert.equal(isNewGamepadSequence(11, 10), true);
  assert.equal(isNewGamepadSequence(10, 11), false);
  assert.equal(isNewGamepadSequence(11, 11), false);
  assert.equal(isNewGamepadSequence(0, 0xffffffff), true);
  assert.equal(isNewGamepadSequence(0xffffffff, 0), false);
  assert.equal(isNewGamepadSequence('12', 11), false);
});

test('virtual-display spec validator admits 30-144Hz even specs up to 4K and rejects invalid ones', () => {
  assert.deepEqual(validVirtualMonitorSpec({ width: 1920, height: 1080, hz: 144 }), { slot: 0, width: 1920, height: 1080, hz: 144 });
  assert.deepEqual(validVirtualMonitorSpec({ slot: 3, width: 1080, height: 2400, hz: 90 }), { slot: 3, width: 1080, height: 2400, hz: 90 });
  assert.equal(validVirtualMonitorSpec({ slot: 4, width: 1920, height: 1080, hz: 60 }), null);
  assert.equal(validVirtualMonitorSpec({ width: 1921, height: 1080, hz: 60 }), null);
  assert.equal(validVirtualMonitorSpec({ width: 1920, height: 1080, hz: 75 }), null);
  assert.equal(validVirtualMonitorSpec({ width: 3840, height: 2400, hz: 60 }), null);
  assert.equal(canAddVirtualMonitor({ totalDisplays: 1, activeVirtualCount: 0 }), true);
  assert.equal(canAddVirtualMonitor({ totalDisplays: 3, activeVirtualCount: 2 }), true);
  assert.equal(canAddVirtualMonitor({ totalDisplays: 4, activeVirtualCount: 3 }), false);
  assert.equal(canAddVirtualMonitor({ totalDisplays: 5, activeVirtualCount: 1 }), false);
});

test('tcp-mapping validates RFC1918 private LAN targets and rejects public/link-local/DNS hosts', () => {
  assert.equal(normalizeTargetHost(undefined), '127.0.0.1');
  assert.equal(normalizeTargetHost(''), '127.0.0.1');
  assert.equal(normalizeTargetHost('127.0.0.1'), '127.0.0.1');
  assert.equal(normalizeTargetHost('10.0.0.8'), '10.0.0.8');
  assert.equal(normalizeTargetHost('172.16.5.20'), '172.16.5.20');
  assert.equal(normalizeTargetHost('172.31.255.1'), '172.31.255.1');
  assert.equal(normalizeTargetHost('192.168.1.50'), '192.168.1.50');
  for (const bad of ['198.51.100.53', '198.51.100.54', '169.254.169.254', '198.51.100.55', '198.51.100.46', '0.0.0.0', '192.168.1.0', '192.168.1.255', 'localhost', 'example.com', '::1']) {
    assert.equal(normalizeTargetHost(bad), null, `expected ${bad} to be rejected`);
  }
  const localEntry = createTcpMapping({ name: 'Local Web', port: 8080 }, []);
  assert.equal(localEntry.host, '127.0.0.1');
  const lanEntry = createTcpMapping({ name: 'NAS Web', host: '192.168.1.50', port: 8080 }, [localEntry]);
  assert.ok(lanEntry);
  assert.equal(lanEntry.host, '192.168.1.50');
  assert.equal(createTcpMapping({ name: 'Dup LAN', host: '192.168.1.50', port: 8080 }, [localEntry, lanEntry]), null);
  assert.equal(createTcpMapping({ name: 'Public Bad', host: '198.51.100.53', port: 53 }, []), null);
  assert.deepEqual(readTcpMappings([localEntry, lanEntry], true), [
    { id: localEntry.id, name: 'Local Web' },
    { id: lanEntry.id, name: 'NAS Web' }
  ]);
});

test('144fps / 100Mbps / 4:4:4 / HDR quality and SDP tuning work while keeping SDR compatibility', () => {
  const high = verifiedQuality({ width: 3840, height: 2160, fps: 144, bitrateKbps: 100000, chroma444: true, hdr: true });
  assert.deepEqual(high, { width: 3840, height: 2160, fps: 144, bitrateKbps: 100000, chroma444: true, hdr: true });
  assert.equal(usesAutoQuality(high), false);
  assert.equal(usesAutoQuality(verifiedQuality({ width: 0, height: 0, fps: 0, bitrateKbps: 0, chroma444: true })), false);

  const sdp = [
    'v=0',
    'm=video 9 UDP/TLS/RTP/SAVPF 96 98 100 102 103',
    'a=rtpmap:96 VP8/90000',
    'a=rtpmap:98 VP9/90000',
    'a=fmtp:98 profile-id=1',
    'a=rtpmap:100 AV1/90000',
    'a=fmtp:100 profile=2',
    'a=rtpmap:102 H264/90000',
    'a=fmtp:102 packetization-mode=1;profile-level-id=42e01f',
    'a=rtpmap:103 rtx/90000',
    'a=fmtp:103 apt=102'
  ].join('\r\n');

  assert.ok(tuneVideoSdp(sdp, 4000, { chroma444: true }).includes('m=video 9 UDP/TLS/RTP/SAVPF 98 100 102 103 96'));
  assert.ok(tuneVideoSdp(sdp, 4000, { hdr: true }).includes('m=video 9 UDP/TLS/RTP/SAVPF 100 102 103 98 96'));
  assert.ok(tuneVideoSdp(sdp, 4000).includes('m=video 9 UDP/TLS/RTP/SAVPF 102 103 96 98 100'));
});

test('local-shortcuts supports new privacy, pointerLock, floatingBall and boss-key actions', () => {
  const base = defaultLocalShortcuts();
  assert.equal(base.privacy, null);
  assert.equal(base.pointerLock, null);
  assert.equal(base.floatingBall, null);
  assert.equal(base.hideAllWindows, null);

  const updated = validateLocalShortcuts({
    ...base,
    privacy: { code: 'KeyP', modifiers: 3 },
    pointerLock: { code: 'KeyL', modifiers: 3 },
    floatingBall: { code: 'KeyB', modifiers: 3 },
    hideAllWindows: { code: 'KeyH', modifiers: 3 }
  });
  assert.deepEqual(readLocalShortcuts(updated), updated);
  assert.throws(() => validateLocalShortcuts({ ...base, privacy: { code: 'KeyP', modifiers: 7 } }), /保留/);
});
