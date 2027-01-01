'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { setImmediate } = require('node:timers/promises');
const test = require('node:test');
const vm = require('node:vm');
const { encodeRgbaPng, frameTexture, nativeCursor, nativeCursorBitmap, openNativeCapture, prepareNativeDesktop } = require('../app/native-capture');
const { sameScreenMode } = require('../app/screen-modes');

const size = { width: 1920, height: 1080 };
const ready = { type: 'ready', x: -1920, y: 0, ...size };
const packet = { type: 'frame', slot: 0, sequence: 1, ...size, timestampUs: 2000, ntHandle: '000000000000012c' };

test('desktop source reuse survives idle time and ignores enumeration from an old topology', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../app/main.js'), 'utf8');
  const functions = source.slice(source.indexOf('let cachedDesktopSources'), source.indexOf("app.on('uu-invalidate-desktop-sources'"));
  const requests = [];
  let now = 0;
  const { resolveDesktopSource, invalidateDesktopSources } = vm.runInNewContext(
    functions + '\n({ resolveDesktopSource, invalidateDesktopSources })', {
      desktopCapturer: { getSources: () => new Promise((resolve) => requests.push(resolve)) },
      performance: { now: () => now }, findDisplay: () => true, process: { env: {} }, setTimeout
    });
  const first = resolveDesktopSource('primary');
  invalidateDesktopSources(true);
  const replacement = resolveDesktopSource('primary');
  assert.equal(requests.length, 2);
  requests[1]([{ display_id: 'primary', id: 'new' }]);
  assert.equal((await replacement).id, 'new');
  requests[0]([{ display_id: 'primary', id: 'old' }]);
  assert.equal((await first).id, 'new');
  now += 90_000;
  assert.equal((await resolveDesktopSource('primary')).id, 'new');
  assert.equal(requests.length, 2);
});

test('initial capture retries a stale source once with fresh approval and respects permission denial', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../app/renderer.js'), 'utf8');
  const functions = source.slice(source.indexOf('async function acquireCapture('), source.indexOf('async function waitForCaptureFrame('));
  for (const failure of ['NotReadableError', 'NotAllowedError']) {
    const approvals = [];
    const window = new EventTarget();
    const current = { id: 'test' };
    const acquire = vm.runInNewContext(functions + '\nacquireCapture', {
      current, window, setTimeout, clearTimeout,
      api: { async requestCapture(id, display, purpose, refresh) {
        approvals.push(refresh);
        window.dispatchEvent(new Event('remote-capture-approved'));
      } },
      navigator: { mediaDevices: { async getDisplayMedia() { throw new DOMException('capture', failure); } } }
    });
    await assert.rejects(acquire(current), { name: failure });
    assert.deepEqual(approvals, failure === 'NotAllowedError' ? [false] : [false, true]);
  }
});

test('startup capture discards stale screens and applies saved scaling before attaching live tracks', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../app/renderer.js'), 'utf8');
  const body = source.slice(source.indexOf('async function attachStartupCapture('), source.indexOf('async function startHost('));
  const quality = { width: 1280, height: 720, fps: 60, bitrateKbps: 4000 };
  for (const outcome of ['closed', 'locked', 'switched', 'live']) {
    const operations = [];
    const video = { readyState: 'live', stop() { operations.push('stop'); } };
    const call = {
      desktopRevision: 1,
      videoSender: { async replaceTrack(track) { assert.equal(track, video); operations.push('attach'); } }
    };
    const sandbox = {
      current: call,
      async acquireCapture() {
        if (outcome === 'closed') sandbox.current = null;
        if (outcome === 'locked') call.hostSecureDesktop = true;
        if (outcome === 'switched') call.desktopRevision++;
        return { getTracks: () => [video], getAudioTracks: () => [], getVideoTracks: () => [video] };
      },
      async setHostEncoding(session, requested, track) {
        assert.equal(session, call);
        assert.equal(requested, quality);
        assert.equal(track, video);
        operations.push('configure');
        return true;
      },
      watchHostAudioTrack() {}, watchHostVideoTrack() {}, refreshHostOutputMute() {}
    };
    const attach = vm.runInNewContext(body + '\nattachStartupCapture', sandbox);
    if (outcome === 'live') {
      await attach(call, false, quality);
      assert.deepEqual(operations, ['configure', 'attach']);
      assert.equal(call.lastQuality, quality);
    } else {
      await assert.rejects(attach(call, false, quality), /桌面已切换/);
      assert.deepEqual(operations, ['stop']);
    }
  }
});

test('startup capture overlaps remote SDP and releases unclaimed tracks if negotiation fails', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../app/renderer.js'), 'utf8');
  const body = source.slice(source.indexOf('async function startHost('), source.indexOf('const events = {'));
  for (const outcome of ['rejected', 'closed', 'locked', 'secure']) {
    const steps = [];
    let complete;
    const pending = new Promise((resolve) => { complete = resolve; });
    const call = { rtc: { async setRemoteDescription() {
      steps.push('sdp');
      await pending;
      if (outcome === 'rejected' || outcome === 'secure') throw Error('invalid offer');
    } } };
    const sandbox = {
      current: call, createCall: () => call, clearDeviceShortcut() {}, noteDescriptionCandidates() {},
      startupVideoQuality() {}, preferredEncoderProfiles: () => [],
      async flushIncoming() {}, notice() {}, errorMessage: (error) => error.message,
      api: { async close() { steps.push('close'); } },
      async acquireCapture() {
        steps.push('capture');
        return { getTracks: () => [{ stop() { steps.push('stop'); } }] };
      }
    };
    const start = vm.runInNewContext(body + '\nstartHost', sandbox);
    const finished = start({ secureDesktop: outcome === 'secure' });
    assert.deepEqual(steps, outcome === 'secure' ? ['sdp'] : ['sdp', 'capture']);
    if (outcome === 'closed') sandbox.current = null;
    if (outcome === 'locked') call.desktopRevision++;
    complete();
    await finished;
    await setImmediate();
    assert.equal(steps.includes('close'), outcome !== 'closed');
    assert.equal(steps.filter((step) => step === 'stop').length, outcome === 'secure' ? 0 : 1);
  }
});

test('the signed answer reserves media streams before capture and native upgrade waits for UDP', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../app/renderer.js'), 'utf8');
  const functions = source.slice(source.indexOf('function syncHostCursor('), source.indexOf('async function restoreHostVideo(')) +
    source.slice(source.indexOf('async function openHostNativeCapture('), source.indexOf('async function applyHostScreenMode(')) +
    source.slice(source.indexOf('const h264EncodingResults ='), source.indexOf('async function setHostEncoding(')) +
    source.slice(source.indexOf('function createLockedMedia('), source.indexOf('const events = {'));
  for (const outcome of ['silent', 'audio', 'failed', 'obsolete-display']) {
    const audioRequested = outcome !== 'silent';
    const video = { kind: 'video', readyState: 'live', stop() { this.readyState = 'ended'; } };
    const audio = { kind: 'audio', addEventListener() {} };
    const native = { kind: 'video', readyState: 'live' };
    const tracks = new Set(audioRequested ? [video, audio] : [video]);
    const stream = {
      getTracks: () => [...tracks], getVideoTracks: () => [video], getAudioTracks: () => [...tracks].filter((track) => track.kind === 'audio'),
      addTrack: (track) => tracks.add(track), removeTrack: (track) => tracks.delete(track),
    };
    const makeSender = () => ({
      track: null,
      setStreams(stream) { this.stream = stream; },
      async replaceTrack(track) { this.track = track; },
    });
    const sender = makeSender();
    const audioSender = makeSender();
    const separateAudio = outcome === 'audio';
    const transceiver = { receiver: { track: video }, sender };
    const stopped = [];
    let answerSent = false;
    let firstFrame;
    let cursorStarted = false;
    let watchdog = false;
    const nativeReady = new Promise((resolve) => { firstFrame = resolve; });
    const requests = [];
    const call = { id: 'direct-session', restartCount: 0, directPathVerified: false, channel: { readyState: 'open' },
      rtc: {
        async setRemoteDescription() {}, getTransceivers: () => audioRequested
          ? [transceiver, { sender: audioSender, receiver: { track: audio } }] : [transceiver],
        async createAnswer() { return { type: 'answer', sdp: 'answer' }; },
        async setLocalDescription(description) { this.localDescription = description; },
      },
    };
    const sandbox = {
      MediaStream: class {}, refreshHostOutputMute() {},
      current: call, createCall: () => call, routeAllowed: (value) => value.directPathVerified, sameScreenMode,
      clearDeviceShortcut() {}, noteDescriptionCandidates() {}, async flushIncoming() {}, watchHostVideoTrack() {},
      sendHostDisplays() {}, configureStartupQuality: async () => {}, setHostEncoding: async () => {},
      startupVideoQuality() {}, autoQuality: {}, directTimeout: 2500, armRecoveryDeadline() { watchdog = true; },
      maxPreviewSlots: 4, tuneVideoSdp: (sdp) => sdp, preferHardwareVideoCodecs() {},
      $: () => ({ srcObject: { getVideoTracks: () => [native] } }),
      setupHostCursor(value) {
        value.hostCursorChannel = { readyState: 'open' };
        value.hostCursor = { start() { cursorStarted = true; }, stop() {} };
      },
      async acquireCapture(_call, withAudio) { assert.equal(withAudio, audioRequested); return stream; },
      async publish(_call, kind) {
        assert.equal(kind, 'answer');
        assert.equal(sender.track, null);
        assert.equal(transceiver.direction, 'sendonly');
        assert.ok(sender.stream);
        if (audioRequested) assert.equal(sender.stream !== audioSender.stream, separateAudio);
        answerSent = true;
        return { cursorOverlay: true };
      },
      api: {
        close() { assert.fail('Failure to upgrade the capture must leave the session open'); },
        startNativeCapture(id, display) { requests.push([id, display]); return nativeReady; },
        watchNativeCursor: () => true,
        async stopNativeCapture(_id, token) { stopped.push(token); },
      },
    };
    const { startHost, syncHostCursor } = vm.runInNewContext(`${functions}\n({ startHost, syncHostCursor })`, sandbox);
    await startHost({ id: call.id, display: 'primary', sdp: 'offer', audioRequested, separateAudio, cursorOffer: true });
    assert.equal(answerSent, true);
    assert.equal(call.hostAudioTrack, audioRequested ? audio : undefined);
    assert.equal(audioSender.track, audioRequested ? audio : null);
    assert.equal(watchdog, true);
    assert.equal(call.descriptionApplied, true);
    assert.deepEqual(requests, []);
    call.directPathVerified = true;
    syncHostCursor(call);
    await setImmediate();
    assert.deepEqual(requests, [[call.id, 'primary']]);
    assert.equal(sender.track, video);
    assert.equal(cursorStarted, false);
    if (outcome === 'obsolete-display') call.displayId = 'secondary';
    firstFrame(outcome === 'failed' ? null : { token: 'native', size });
    await setImmediate();
    const upgraded = outcome === 'silent' || outcome === 'audio';
    assert.equal(sender.track, upgraded ? native : video, outcome);
    assert.equal(cursorStarted, upgraded, outcome);
    assert.equal(video.readyState, upgraded ? 'ended' : 'live', outcome);
    assert.equal(tracks.has(audio), audioRequested);
    assert.deepEqual(stopped, outcome === 'obsolete-display' ? ['native'] : []);
  }
});

test('switching the capture source reuses the cursor channel and retains the approved fallback if the replacement is unusable', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../app/renderer.js'), 'utf8');
  const functions = source.slice(source.indexOf('function closeHostNativeCapture('), source.indexOf('async function restoreHostVideo(')) +
    source.slice(source.indexOf('async function openHostNativeCapture('), source.indexOf('async function applyHostScreenMode('));
  for (const failure of [null, 'wrong-size', 'replace-rejected', 'restart']) {
    const stopped = [];
    const fallback = { readyState: 'live', stop: () => stopped.push('fallback') };
    const native = { readyState: 'live' };
    const tracks = new Set([fallback]);
    const channel = { readyState: 'open' };
    const call = {
      id: 'shared-room', displayId: 'secondary', restartCount: 0, cursorNegotiated: true,
      hostCursorChannel: channel, hostCursor: { stop() {} },
      local: { addTrack: (track) => tracks.add(track), removeTrack: (track) => tracks.delete(track) },
      videoSender: { track: fallback, async replaceTrack(track) {
        if (track === native && failure === 'replace-rejected') throw Error('Cannot use track');
        this.track = track;
        if (track === native && failure === 'restart') call.restartCount++;
      } }
    };
    const select = vm.runInNewContext(functions + '\nselectNativeHostTrack', {
      current: call, routeAllowed: () => true, sameScreenMode,
      $: () => ({ srcObject: { getVideoTracks: () => [native] } }),
      setupHostCursor() { assert.fail('The negotiated cursor data channel must be reused'); },
      api: {
        async startNativeCapture(id, display) {
          assert.equal(id, call.id);
          assert.equal(display, 'secondary');
          return { token: 'new-capture', size: failure === 'wrong-size' ? { width: 1280, height: 720 } : size };
        },
        watchNativeCursor: () => true,
        async stopNativeCapture(_id, token) { stopped.push(token); }
      }
    });
    await select(call, fallback, size);
    const selected = failure === null ? native : fallback;
    assert.equal(call.hostCursorChannel, channel);
    assert.equal(call.videoSender.track, selected, failure);
    assert.deepEqual([...tracks], [selected], failure);
    assert.deepEqual(stopped, [failure === null ? 'fallback' : 'new-capture'], failure);
    assert.equal(call.nativeCapture?.track, failure === null ? native : undefined, failure);
  }
});

test('locking an established host releases desktop capture and restores media on the same senders after unlock', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../app/renderer.js'), 'utf8');
  const functions = source.slice(source.indexOf('function watchHostAudioTrack('), source.indexOf('async function startHost('));
  const track = () => ({
    enabled: true, readyState: 'live', addEventListener() {},
    stop() { this.readyState = 'ended'; }
  });
  const stream = (video, audio) => ({
    getTracks: () => [video, audio], getVideoTracks: () => [video], getAudioTracks: () => [audio]
  });
  const sender = (initial) => ({ track: initial, async replaceTrack(next) { this.track = next; } });
  const original = stream(track(), track());
  const placeholder = stream(track(), track());
  const resumed = stream(track(), track());
  const call = {
    id: 'desktop', hostSecureDesktop: true, descriptionApplied: true, desktopRevision: 1,
    local: original, videoSender: sender(original.getVideoTracks()[0]), audioSender: sender(original.getAudioTracks()[0])
  };
  const messages = [];
  let placeholderClosed = false;
  let nativeClosed = false;
  const sandbox = {
    current: call,
    createLockedMedia(withAudio) {
      assert.equal(withAudio, true);
      return { stream: placeholder, close() { placeholderClosed = true; } };
    },
    async acquireCapture(_, audio) {
      assert.equal(call.hostSecureDesktop, false);
      assert.equal(audio, true);
      return resumed;
    },
    watchHostVideoTrack() {}, setHostEncoding: async () => {}, autoQuality: {},
    syncHostCursor() {}, sendHostDisplays() {}, sendData(_, message) { messages.push(message); },
    async closeHostNativeCapture() { nativeClosed = true; },
    api: { close() { assert.fail('The WebRTC session must remain established'); } }
  };
  const { showLockedMedia, resumeLockedCapture } = vm.runInNewContext(
    functions + '\n({ showLockedMedia, resumeLockedCapture })', sandbox);
  const video = call.videoSender;
  const audio = call.audioSender;
  await showLockedMedia(call);
  assert.equal(nativeClosed, true);
  assert.equal(video.track, placeholder.getVideoTracks()[0]);
  assert.equal(audio.track, placeholder.getAudioTracks()[0]);
  assert.ok(original.getTracks().every((item) => !item.enabled && item.readyState === 'ended'));
  await resumeLockedCapture(call);
  assert.equal(video.track, placeholder.getVideoTracks()[0]);
  call.hostSecureDesktop = false;
  call.desktopRevision++;
  await resumeLockedCapture(call);
  assert.equal(video.track, resumed.getVideoTracks()[0]);
  assert.equal(audio.track, resumed.getAudioTracks()[0]);
  assert.ok(resumed.getTracks().every((item) => item.enabled));
  assert.equal(placeholderClosed, true);
  assert.equal(call.lockedMedia, undefined);
  assert.equal(JSON.stringify(messages), '[{"type":"secure-desktop-state","locked":false}]');
});

function fixture(maxFps, readbackOnHdr = false) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  if (readbackOnHdr) child.stderr = new PassThrough();
  const commands = [];
  const imports = [];
  const send = [];
  const cursors = [];
  let args;
  let failures = 0;
  let allowed = true;
  child.stdin.on('data', (line) => commands.push(line.toString()));
  const worker = openNativeCapture({
    binary: 'capture.exe',
    maxFps,
    readbackOnHdr,
    readbackFrame: readbackOnHdr ? () => assert.fail('SDR capture must keep shared textures') : undefined,
    bounds: { x: -1920, y: 0, ...size },
    target: { frame: {}, token: 'guard' },
    start: (_binary, options) => { args = options; return child; },
    sharedTexture: {
      importSharedTexture({ textureInfo, allReferencesReleased }) {
        const item = { textureInfo, allReferencesReleased, released: false };
        imports.push(item);
        return { release: () => { item.released = true; } };
      },
      sendSharedTexture(options, token) {
        return new Promise((resolve) => send.push({ options, token, resolve }));
      }
    },
    available: () => allowed,
    failed: () => { failures++; },
    cursorChanged: (cursor) => cursors.push(cursor)
  });
  const emit = (...values) => child.stdout.write(values.map((value) => JSON.stringify(value)).join('\n') + '\n');
  return { child, commands, imports, send, cursors, worker, emit, args,
    failures: () => failures, revoke: () => { allowed = false; } };
}

test('prepared desktop cannot emit frames before activation and only matches its original monitor', async () => {
  for (const outcome of ['cancel', 'wrong-display', 'early-output', 'activate', 'dxgi']) {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()
    });
    const commands = [];
    child.stdin.on('data', line => commands.push(line.toString()));
    const bounds = { x: -1920, y: 0, ...size };
    const pending = prepareNativeDesktop('capture.exe', bounds, (_binary, args) => {
      assert.deepEqual(args.slice(-2), ['--readback-on-hdr', outcome === 'dxgi' ? '--standby' : '--wait-start']);
      return child;
    }, outcome === 'dxgi');
    assert.equal(pending.ready(), false);
    child.stdout.write('{"type":');
    child.stdout.write('"prepared"}\n');
    assert.equal(pending.ready(), true);
    assert.deepEqual(commands, []);
    if (outcome === 'cancel') pending.stop();
    if (outcome === 'early-output') child.stdout.write(JSON.stringify(packet) + '\n');
    const prepared = pending.take(outcome === 'wrong-display' ? { ...bounds, x: 0 } : bounds);
    const preferDxgi = outcome === 'dxgi';
    if (!preferDxgi && outcome !== 'activate') {
      assert.equal(prepared, null);
      assert.deepEqual(commands, ['stop\n']);
      continue;
    }
    assert.equal(prepared, child);
    const worker = openNativeCapture({ prepared, preferDxgi, bounds, target: {}, readbackOnHdr: true, maxFps: 30,
      available: () => true, readbackFrame() {}, failed: () => assert.fail('unexpected capture failure') });
    assert.deepEqual(commands, [preferDxgi ? 'fps 30\nstart-dxgi\n' : 'fps 30\nstart\n']);
    child.stdout.write(JSON.stringify({ ...ready, dxgi: preferDxgi }) + '\n');
    assert.equal(await worker.configured, true);
    assert.equal(!!worker.displayColor().dxgi, preferDxgi);
    worker.useWindowCapture();
    if (preferDxgi) {
      assert.equal(commands.at(-1), 'use-wgc\n');
      child.stdout.write('{"type":"wgc-active"}\n');
      assert.equal(worker.displayColor().dxgi, undefined);
    } else assert.equal(commands.length, 1);
    worker.stop();
    assert.equal(pending.take(bounds), null);
  }
});

test('HDR detection keeps the zero-copy texture path for SDR monitors', async () => {
  const f = fixture(60, true);
  f.emit({ ...ready, hdrDisplay: false, readback: false }, packet);
  assert.equal(await f.worker.configured, true);
  assert.equal(f.imports.length, 1);
  f.send[0].resolve();
  assert.equal(await f.worker.started, true);
  assert.equal(f.failures(), 0);
  f.worker.stop();
});

test('HDR capture selects I420 readback without delaying the independent cursor', async () => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough()
  });
  const cursors = [];
  const frames = [];
  const commands = [];
  let allowed = true;
  child.stdin.on('data', (chunk) => commands.push(chunk.toString()));
  const worker = openNativeCapture({
    binary: 'capture.exe', bounds: { x: 0, y: 0, width: 4, height: 4 }, target: {},
    start: (_binary, args, options) => {
      assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
      assert.equal(args.at(-1), '--readback-on-hdr');
      return child;
    },
    available: () => allowed, failed: () => assert.fail('capture unexpectedly failed'),
    cursorChanged: (sample) => cursors.push(sample),
    readbackOnHdr: true,
    readbackFrame: ({ sequence, pixels }) => frames.push([sequence, Buffer.from(pixels)])
  });
  const position = { type: 'cursor', visible: true, x: 0.5, y: 0.5, shape: 'arrow' };
  const cursor = JSON.stringify(position);
  child.stderr.write(cursor.slice(0, 20));
  child.stderr.write(cursor.slice(20) + '\r\n');
  assert.equal(cursors.length, 1);
  child.stdout.write(JSON.stringify({ type: 'ready', x: 0, y: 0, width: 4, height: 4, hdrDisplay: true, readback: true }) + '\n');
  assert.equal(await worker.configured, true);
  child.stdout.write('{"type":"readback","sequence":1,"timestampUs":1000}\n');
  child.stdout.write(Buffer.alloc(8, 10));
  child.stderr.write(JSON.stringify({ ...position, x: 0.75 }) + '\r\n');
  assert.deepEqual(cursors.map((sample) => sample.x), [0.5, 0.75]);
  assert.equal(frames.length, 0);
  child.stdout.write(Buffer.alloc(16, 10));
  assert.deepEqual(frames, [[1, Buffer.alloc(24, 10)]]);
  assert.equal(worker.acknowledgeReadback(1), true);
  assert.equal(await worker.started, true);
  child.stdout.write('{"type":"readback","sequence":2,"timestampUs":2000}\n');
  child.stdout.write(Buffer.alloc(24, 20));
  assert.deepEqual(frames, [[1, Buffer.alloc(24, 10)], [2, Buffer.alloc(24, 20)]]);
  assert.deepEqual(commands, ['ack 0 1\n']);
  allowed = false;
  child.stderr.write(JSON.stringify({ ...position, x: 1 }) + '\r\n');
  assert.equal(cursors.length, 2);
  worker.stop();
});

test('capture starts at its session cap and accepts distinct supported rates only while authorized', () => {
  const automatic = fixture();
  assert.deepEqual(automatic.args.slice(-2), ['--max-fps', '60']);
  automatic.worker.stop();
  const f = fixture(144);
  assert.deepEqual(f.args.slice(-2), ['--max-fps', '144']);
  for (const invalid of [0, 29, 145, '60']) assert.equal(f.worker.setFrameRate(invalid), false);
  assert.equal(f.worker.setFrameRate(30), true);
  assert.equal(f.worker.setFrameRate(30), true);
  assert.equal(f.worker.setFrameRate(120), true);
  f.revoke();
  assert.equal(f.worker.setFrameRate(90), false);
  f.worker.stop();
  assert.equal(f.worker.setFrameRate(144), false);
  assert.deepEqual(f.commands, ['fps 30\n', 'fps 120\n', 'stop\n']);
});

test('verifies exact monitor dimensions, sequence and native handle encoding', () => {
  const info = frameTexture(packet, size, 0, 0);
  assert.equal(info.handle.ntHandle.readBigUInt64LE(), 0x12cn);
  assert.equal(info.pixelFormat, 'bgra');
  assert.equal(frameTexture({ ...packet, width: 1919 }, size, 0, 0), null);
  assert.equal(frameTexture({ ...packet, slot: 3 }, size, 0, 0), null);
  assert.equal(frameTexture({ ...packet, ntHandle: '0000000000000000' }, size, 0, 0), null);
  assert.equal(frameTexture(packet, size, 1, 0), null);
  assert.equal(frameTexture(packet, size, 0, 2000), null);
});

test('transfers the newest waiting frame and acknowledges borrowed slots only after final release', async () => {
  const f = fixture();
  assert.equal(f.worker.capturing(), false);
  f.emit(ready);
  assert.equal(await f.worker.configured, true);
  assert.equal(f.worker.capturing(), true);
  assert.equal(f.worker.usable(), false);
  f.emit(packet);
  await setImmediate();
  assert.equal(f.send[0].token, 'guard');
  assert.equal(f.worker.usable(), false);
  f.emit({ ...packet, slot: 1, sequence: 2, timestampUs: 2200 });
  assert.deepEqual(f.commands, []);
  f.emit({ ...packet, slot: 2, sequence: 3, timestampUs: 2400 });
  assert.deepEqual(f.commands, ['ack 1 2\n']);
  assert.equal(f.imports.length, 1);
  f.send[0].resolve();
  assert.equal(await f.worker.started, true);
  await setImmediate();
  assert.equal(f.worker.usable(), true);
  assert.equal(f.imports[0].released, true);
  assert.deepEqual(f.imports.map(({ textureInfo }) => textureInfo.timestamp), [2000, 2400]);
  assert.deepEqual(f.imports[0].textureInfo.colorSpace, { primaries: 'bt709', transfer: 'srgb', matrix: 'rgb', range: 'full' });
  assert.deepEqual(f.commands, ['ack 1 2\n']);
  f.imports[0].allReferencesReleased();
  f.send[1].resolve();
  await setImmediate();
  f.imports[1].allReferencesReleased();
  assert.deepEqual(f.commands, ['ack 1 2\n', 'ack 0 1\n', 'ack 2 3\n']);
  f.worker.stop();
  assert.equal(f.worker.capturing(), false);
  assert.equal(f.failures(), 0);
});

test('starts with the newest frame in a read batch and discards pending work on revocation', async () => {
  const f = fixture();
  f.emit(ready, packet, { ...packet, slot: 1, sequence: 2, timestampUs: 2200 });
  assert.deepEqual(f.imports.map(({ textureInfo }) => textureInfo.timestamp), [2200]);
  assert.deepEqual(f.commands, ['ack 0 1\n']);
  f.emit({ ...packet, slot: 2, sequence: 3, timestampUs: 2400 });
  f.revoke();
  f.send[0].resolve();
  assert.equal(await f.worker.started, false);
  assert.equal(f.worker.usable(), false);
  assert.equal(f.send.length, 1);
  assert.equal(f.imports[0].released, true);
  assert.equal(f.failures(), 1);
  assert.deepEqual(f.commands, ['ack 0 1\n', 'stop\n']);
});

test('halts unauthorized transfers, rejects slot reuse and suppresses unchanged cursor samples', async () => {
  const revoked = fixture();
  revoked.emit(ready);
  revoked.revoke();
  revoked.emit(packet);
  assert.equal(await revoked.worker.started, false);
  assert.equal(revoked.imports.length, 0);
  assert.equal(revoked.failures(), 1);

  const reused = fixture();
  reused.emit(ready);
  reused.emit({ type: 'cursor', visible: false });
  reused.emit({ type: 'cursor', visible: false });
  assert.deepEqual(reused.cursors, [{ visible: false }]);
  reused.emit(packet);
  await setImmediate();
  reused.emit({ ...packet, sequence: 2, timestampUs: 2250 });
  assert.equal(await reused.worker.started, false);
  reused.send[0].resolve();
  await setImmediate();
  assert.equal(reused.failures(), 1);
  assert.equal(reused.imports[0].released, true);
});

test('rejects a monitor with equal dimensions at the wrong desktop position', async () => {
  const f = fixture();
  f.emit({ ...ready, x: 0 });
  f.emit(packet);
  assert.equal(await f.worker.configured, false);
  assert.equal(await f.worker.started, false);
  assert.equal(f.imports.length, 0);
});

test('encodes custom cursor RGBA bitmaps to PNG and validates bitmapId fields', async () => {
  const rgba = Buffer.from([
    255, 0, 0, 255, 0, 255, 0, 255,
    0, 0, 255, 255, 255, 255, 255, 128
  ]);
  const png = encodeRgbaPng(2, 2, rgba);
  assert.ok(png);
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  const parsed = nativeCursorBitmap({
    type: 'cursor-bitmap', id: '0123456789abcdef', width: 2, height: 2, hotspotX: 1, hotspotY: 0,
    rgba: rgba.toString('base64')
  });
  assert.ok(parsed);
  assert.equal(parsed.id, '0123456789abcdef');
  assert.ok(parsed.png.startsWith('iVBORw0KGgo'));
  assert.equal(nativeCursorBitmap({ ...parsed, rgba: 'AA==', width: 2, height: 2 }), null);
  assert.equal(nativeCursorBitmap({ id: '0123456789abcdef', width: 65, height: 1, hotspotX: 0, hotspotY: 0, rgba: rgba.toString('base64') }), null);
  assert.equal(nativeCursorBitmap({ id: '0123456789abcdef', width: 2, height: 2, hotspotX: 2, hotspotY: 0, rgba: rgba.toString('base64') }), null);

  assert.deepEqual(nativeCursor({ visible: true, x: 0.25, y: 0.5, shape: 'arrow', bitmapId: '0123456789abcdef' }), {
    visible: true, x: 0.25, y: 0.5, shape: 'arrow', bitmapId: '0123456789abcdef'
  });
  assert.deepEqual(nativeCursor({ visible: false, offScreen: true, shape: 'hand', bitmapId: '0123456789abcdef' }), {
    visible: false, offScreen: true, shape: 'hand', bitmapId: '0123456789abcdef'
  });
  assert.deepEqual(nativeCursor({ visible: false }), { visible: false });
  assert.equal(nativeCursor({ visible: false, offScreen: true, shape: 'arrow', bitmapId: 'bad-id' }), null);
  assert.equal(nativeCursor({ visible: true, x: 0.25, y: 0.5, shape: 'arrow', bitmapId: 'bad-id' }), null);

  const bitmaps = [];
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  const cursors = [];
  let failures = 0;
  const worker = openNativeCapture({
    binary: 'capture.exe',
    bounds: { x: -1920, y: 0, ...size },
    target: { frame: {}, token: 'guard' },
    start: () => child,
    sharedTexture: { importSharedTexture: () => ({ release() {} }), sendSharedTexture: async () => {} },
    available: () => true,
    failed: () => { failures++; },
    cursorChanged: (cursor) => cursors.push(cursor),
    bitmapReady: (bitmap) => bitmaps.push(bitmap)
  });
  child.stdout.write(JSON.stringify({ ...ready, hdrDisplay: true, bitsPerColor: 10 }) + '\n');
  assert.deepEqual(worker.displayColor(), { hdrDisplay: true, bitsPerColor: 10 });
  child.stdout.write(JSON.stringify({
    type: 'cursor-bitmap', id: '0123456789abcdef', width: 2, height: 2, hotspotX: 1, hotspotY: 0,
    rgba: rgba.toString('base64')
  }) + '\n');
  child.stdout.write(JSON.stringify({
    type: 'cursor', visible: true, x: 0.5, y: 0.5, shape: 'arrow', bitmapId: '0123456789abcdef'
  }) + '\n');
  assert.equal(failures, 0);
  assert.equal(bitmaps.length, 1);
  assert.equal(bitmaps[0].id, '0123456789abcdef');
  assert.equal(cursors.length, 1);
  assert.equal(cursors[0].bitmapId, '0123456789abcdef');
  worker.stop();
});

test('cold desktop races real video and releases a late GPU track without waiting for audio', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../app/renderer.js'), 'utf8');
  const section = source.slice(source.indexOf('async function firstDesktopSource('), source.indexOf('async function attachStartupCapture('));
  const closed = [];
  const first = vm.runInNewContext(section + '\nfirstDesktopSource', {
    closeHostNativeCapture: call => closed.push(call.nativeCapture)
  });
  const capture = { track: { readyState: 'live' } };
  const call = { nativeCapture: capture };
  const waiting = new Promise(() => {});
  assert.equal(await first(call, waiting, Promise.resolve(capture)), capture);
  let resolveGpu;
  const pending = new Promise(resolve => { resolveGpu = resolve; });
  assert.equal(await first(call, Promise.resolve({}), pending), undefined);
  resolveGpu(capture);
  await setImmediate();
  assert.deepEqual(closed, [capture]);
  assert.equal(await first(call, Promise.reject(Error('audio')), Promise.resolve(capture)), capture);
  assert.equal(await first(call, waiting, Promise.resolve(undefined)), undefined);
});
