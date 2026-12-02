'use strict';

const assert = require('node:assert/strict');
const { generateKeyPairSync, randomBytes, randomUUID, sign } = require('node:crypto');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const appDir = path.join(__dirname, '../app');
const source = fs.readFileSync(path.join(appDir, 'main.js'), 'utf8');
const fingerprint = Array.from({ length: 32 }, () => 'EF').join(':');
const sdp = `v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=fingerprint:sha-256 ${fingerprint}\r\n`;

function identity() {
  const pair = generateKeyPairSync('ed25519');
  return { key: pair.privateKey, id: pair.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64url') };
}

function fixture(nativeWorker, privacy) {
  const host = identity();
  const viewer = identity();
  const handlers = new Map();
  const events = [];
  const outgoing = [];
  const writtenInput = [];
  let inputStarts = 0;
  let displayIds = ['101', '202'];
  const confirmations = [];
  let saved;
  let consentCount = 0;
  const win = {
    isDestroyed: () => false, isFocused: () => true, flashFrame() {},
    webContents: { mainFrame: {}, setBackgroundThrottling() {}, send(_channel, event) { events.push(event); } }
  };
  const electron = {
    app: {
      getPath: () => 'unused', commandLine: { getSwitchValue: () => '', appendSwitch() {} },
      requestSingleInstanceLock: () => true, whenReady: () => new Promise(() => {}), on() {}, emit() {}
    },
    dialog: { showMessageBox: () => { consentCount++; return Promise.resolve(confirmations.shift()); } },
    Notification: { isSupported: () => false },
    globalShortcut: { register: () => true, unregister() {} },
    safeStorage: { encryptString: (value) => value },
    protocol: { registerSchemesAsPrivileged() {} },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    sharedTexture: nativeWorker && { importSharedTexture() {} },
    screen: { getPrimaryDisplay: () => ({ id: '101' }), getAllDisplays: () => displayIds.map((id, index) => ({ id, scaleFactor: 1,
      bounds: { x: index * 1920, y: 0, width: 1920, height: 1080 }, size: { width: 1920, height: 1080 } })),
    dipToScreenRect: (_window, bounds) => bounds }
  };
  const data = { host, viewer, win, outgoing };
  if (privacy) privacy.updateDisplays = (ids) => { displayIds = ids; };
  const script = new vm.Script(source + `
    win = data.win;
    win.webContents.mainFrame.url = DISPLAY_URI;
    privateKey = data.host.key;
    profile = { id: data.host.id, origin: 'https://fixture.test', preventSleep: false, trustedHosts: {}, trustedControllers: {} };
    selectedDisplay = '101';
    allowHosting = ready = true;
    ws = { readyState: 1, send: (value) => data.outgoing.push(JSON.parse(value)) };
    bindIpc();
    data.setCode = (secret) => { hostCode = { secret, expires: Date.now() + 10000 }; };
    data.startupHosting = (name, savedDisplay) => {
      profile.name = name;
      profile.startupDisplay = savedDisplay;
      allowHosting = false;
      selectedDisplay = undefined;
      restoreStartupHosting();
      return selectedDisplay;
    };
    data.proof = (secret, id) => pairingProof(secret, data.viewer.id, data.host.id, id).toString('base64url');
    data.receive = receiveSignal;
    data.close = closeSession;
    data.end = handleServerSessionEnd;
    data.dropSignal = () => closeAfterSignalingLoss('offline', true);
    data.state = () => ({ active, activeFileSession, hostRecovery, controllerRecovery });
    data.lockWindows = () => onWindowsLocked();
    data.unlockWindows = () => resumeHosting(false);
    data.trustController = (permissions) => { profile.trustedControllers[data.viewer.id] = { permissions }; };
    data.canInput = (id, allowSecureAttention) => canHostInput(id, allowSecureAttention);
    data.bootProfileProjection = bootProfileProjection;
    data.setVirtualDisplayAllowed = (allowed) => { profile.virtualDisplayAllowed = allowed; };
    data.privacyEnabled = () => privacyScreen?.enabled === true;
    data.privacyDisplayMetricsAllowed = (id) => privacyDisplayMetricsMayChange(active, { id });
    data.approveCapture = (display) => {
      active.switchCapture = { display, expires: performance.now() + 1000 };
    };
    data.trustHost = (peer, grant) => { profile.trustedHosts[peer] = grant; };
    data.setQuality = (quality) => {
      profile.videoQualityByOrigin = updateVideoQualityChoice(profile.videoQualityByOrigin, profile.origin, data.viewer.id, quality);
    };
    data.attachCapture = (token, worker) => {
      active.nativeCapture = { target: { token, frame: win.webContents.mainFrame }, worker };
    };
  `);
  script.runInNewContext({
    require(name) {
      if (name === 'electron') return electron;
      if (name === 'ws') return { OPEN: 1 };
      if (name === 'node:child_process') return {
        ...require(name),
        spawn(file, args) {
          assert.equal(path.basename(file), 'RemoteInput.exe');
          assert.deepEqual([...args], []);
          inputStarts++;
          const child = new EventEmitter();
          child.stdin = Object.assign(new EventEmitter(), {
            writable: true, writableLength: 0,
            write(command) { writtenInput.push(command); },
            end(command) { writtenInput.push(command); child.emit('close'); }
          });
          return child;
        }
      };
      if (name === 'node:fs') return { existsSync: () => Boolean(nativeWorker),
        writeFileSync: (_target, value) => { saved = JSON.parse(value); }, renameSync() {} };
      if (name === './native-capture' && nativeWorker) return { openNativeCapture: nativeWorker };
      if (name === './virtual-display' && privacy) return {
        ...require(path.join(appDir, 'virtual-display')),
        probeVirtualDisplayDriver: async () => ({ driverInstalled: privacy.installed, maxSlots: 4, monitors: [] }),
        openVirtualDisplayGuardian(_helper, forPrivacy) {
          privacy.usesSignedDriver = forPrivacy === true;
          let close;
          const closed = new Promise((resolve) => { close = resolve; });
          return {
            closed,
            query: async () => forPrivacy && !privacy.signedDriver && !privacy.installed
              ? { ok: false, error: 'driver' }
              : { ok: true, state: { superTakeover: displayIds[0] === '303' } },
            async preparePrivacy() {
              privacy.updateDisplays(['101', '202', '303']);
              return { ok: true, state: { superTakeover: false } };
            },
            async isolatePrivacy() {
              privacy.updateDisplays(['303']);
              return { ok: true, state: { superTakeover: true } };
            },
            async restorePrivacy() {
              privacy.updateDisplays(['101', '202']);
              return { ok: true, state: { superTakeover: false } };
            },
            async superEnter(slot, width, height, hz, takeover) {
              assert.deepEqual([slot, width, height, hz, takeover], [0, 1920, 1080, 60, true]);
              privacy.updateDisplays(['303']);
              return { ok: true, state: { superTakeover: true } };
            },
            async superExit(slot) {
              assert.equal(slot, 0);
              privacy.updateDisplays(['101', '202']);
              return { ok: true, state: { superTakeover: false } };
            },
            stop() {
              privacy.updateDisplays(['101', '202']);
              privacy.stopped = true;
              close();
            }
          };
        }
      };
      if (name === './file-transfer') return { FileTransfer: class { async close() {} } };
      return name.startsWith('.') ? require(path.resolve(appDir, name)) : require(name);
    },
    __dirname: appDir, data, process: { platform: 'win32', env: {} }, Buffer, AbortController, performance,
    setTimeout, clearTimeout, setInterval, clearInterval
  });
  const ipc = (name, value) => handlers.get(name)({ sender: win.webContents, senderFrame: win.webContents.mainFrame }, value);
  function peerSignal(kind, id, payload) {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const text = Buffer.from(['uu-signal-v1', viewer.id, host.id, kind, id, body].join('\n'));
    return data.receive(viewer.id, { kind, session: id, body, signature: sign(null, text, viewer.key).toString('base64url') });
  }
  async function offer({ permissions = ['view', 'input'], secret, fileOnly = false, initialQuality, cursorOverlay, preferredDisplay } = {}) {
    const id = randomBytes(16).toString('base64url');
    const text = fileOnly ? `v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 ${fingerprint}\r\n` : sdp;
    await peerSignal('offer', id, { issuedAt: Date.now(), directOnly: true, sdp: text, permissions, initialQuality, cursorOverlay,
      preferredDisplay, proof: secret && data.proof(secret, id) });
    return id;
  }
  const lastClose = () => {
    const message = outgoing.findLast(({ message }) => message?.kind === 'close')?.message;
    return message && { id: message.session, ...JSON.parse(Buffer.from(message.body, 'base64url')) };
  };
  return { ...data, ipc, events, offer, peerSignal, lastClose, confirmations,
    consentCount: () => consentCount, saved: () => saved, writtenInput, inputStarts: () => inputStarts };
}

test('registered devices host on the primary screen by default and a saved stop stays off', async () => {
  const f = fixture();
  assert.equal(f.startupHosting('', undefined), undefined);
  assert.equal(f.startupHosting('Fixture', undefined), '101');
  assert.equal(f.startupHosting('Fixture', '202'), '202');
  assert.equal(f.startupHosting('Fixture', '303'), undefined);
  assert.equal(f.startupHosting('Fixture', undefined), '101');
  await f.ipc('remote:hosting', { enabled: false });
  assert.equal(f.saved().startupDisplay, null);
  assert.equal(f.startupHosting('Fixture', f.saved().startupDisplay), undefined);
});

test('physical-screen privacy commits only after capture switches and then permits the same session to click', async () => {
  const native = { installed: false, signedDriver: true };
  const f = fixture(undefined, native);
  f.trustController(['view', 'input']);
  f.setVirtualDisplayAllowed(true);
  const id = await f.offer({ preferredDisplay: '202' });
  assert.equal(await f.ipc('remote:established', id), true);
  const toggle = (enabled) => f.ipc('remote:privacy', { id, enabled, remotely: true });
  const switchDisplay = (display) => {
    f.approveCapture(display);
    return f.ipc('remote:switch-display', { id, display });
  };
  const finish = () => f.ipc('remote:privacy-finish', { id, switched: true });
  const click = () => f.ipc('remote:input', { id, event: { type: 'button', button: 0, down: true, x: 0.25, y: 0.25 } });

  assert.equal((await toggle(true)).display, '303');
  assert.equal(native.usesSignedDriver, true);
  assert.equal(f.privacyEnabled(), false);
  assert.equal(click(), false);
  assert.equal(switchDisplay('303').current, '303');
  assert.equal((await finish()).enabled, true);
  assert.equal(f.privacyEnabled(), true);
  assert.equal(f.privacyDisplayMetricsAllowed('303'), true);
  assert.equal(f.privacyDisplayMetricsAllowed('202'), false);
  assert.equal(f.state().active.id, id);
  assert.equal(click(), true);
  assert.match(f.writtenInput.at(-1), /^button\|0\|1\|479\|269\n$/);
  assert.equal(f.saved(), undefined, 'the temporary monitor is not saved as a preferred screen');

  assert.equal((await toggle(false)).display, '202');
  assert.equal(click(), false);
  assert.equal(switchDisplay('202').current, '202');
  assert.equal((await finish()).enabled, false);
  assert.equal(f.privacyDisplayMetricsAllowed('202'), true);
  assert.equal(f.privacyDisplayMetricsAllowed('303'), false);
  assert.equal(native.stopped, true);
  assert.equal(click(), true);
  assert.match(f.writtenInput.at(-1), /^button\|0\|1\|2399\|269\n$/);
  assert.equal(f.state().active.id, id);
  f.close();
});

test('privacy requires local permission and a driver, and leaves input on the original desktop on rejection', async () => {
  const native = { installed: false };
  const f = fixture(undefined, native);
  f.trustController(['view', 'input']);
  const id = await f.offer();
  assert.equal(await f.ipc('remote:established', id), true);
  const request = { id, enabled: true, remotely: true };
  assert.equal((await f.ipc('remote:privacy', request)).error, 'permission');
  f.setVirtualDisplayAllowed(true);
  assert.equal((await f.ipc('remote:privacy', request)).error, 'driver');

  assert.equal(f.ipc('remote:view-only', { id, enabled: true }), true);
  assert.equal((await f.ipc('remote:privacy', request)).error, 'permission');
  assert.equal(f.ipc('remote:view-only', { id, enabled: false }), true);
  assert.equal(f.privacyEnabled(), false);
  assert.equal(f.ipc('remote:input', { id, event: { type: 'move', x: 0.3, y: 0.3 } }), true);
  assert.equal(native.stopped, true);
  f.close();
});

test('a failed privacy switch restores capture in the same room, and disconnect closes the native lease', async () => {
  for (const disconnect of [false, true]) {
    const native = { installed: true };
    const f = fixture(undefined, native);
    f.trustController(['view', 'input']);
    f.setVirtualDisplayAllowed(true);
    const id = await f.offer();
    assert.equal(await f.ipc('remote:established', id), true);
    assert.equal((await f.ipc('remote:privacy', { id, enabled: true, remotely: true })).display, '303');
    if (!disconnect) {
      const route = await f.ipc('remote:privacy-finish', { id, switched: false });
      assert.equal(route.display, '101');
      f.approveCapture(route.display);
      assert.equal(f.ipc('remote:switch-display', { id, display: route.display }).current, '101');
      const state = await f.ipc('remote:privacy-finish', { id, switched: true });
      assert.equal(state.enabled, false);
      assert.equal(state.error, 'capture');
      assert.equal(f.state().active.id, id);
    }
    f.close();
    assert.equal(native.stopped, true);
    assert.equal(f.state().active, undefined);
    assert.equal(f.privacyEnabled(), false);
    assert.equal(await f.ipc('remote:privacy-finish', { id, switched: true }), undefined);
  }
});

test('Windows lock retains an established session and suspends host access until local unlock', async () => {
  const f = fixture();
  f.trustController(['view', 'input', 'files']);
  const id = await f.offer();
  assert.equal(await f.ipc('remote:established', id), true);
  const fileId = await f.offer({ permissions: ['files'], fileOnly: true });
  assert.equal(f.state().activeFileSession.id, fileId);
  assert.equal(f.canInput(id), true);

  f.lockWindows();
  assert.equal(f.state().active.id, id);
  assert.equal(f.state().activeFileSession, undefined);
  assert.equal(f.canInput(id), false);
  assert.equal(f.canInput(id, true), true);
  assert.equal(await f.ipc('remote:power', { id, action: 'restart' }), false);
  const pending = await f.offer();
  assert.deepEqual(f.lastClose(), { id: pending });

  f.trustController(['view']);
  assert.equal(f.canInput(id, true), false);
  f.trustController(['view', 'input']);
  f.unlockWindows();
  assert.equal(f.canInput(id), true);
  f.close();
});

test('after Windows locks, remembered peers can connect and wait for the desktop to unlock', async () => {
  const f = fixture();
  f.lockWindows();
  const blocked = await f.offer();
  assert.deepEqual(f.lastClose(), { id: blocked, reason: 'authorization-revoked' });

  f.trustController(['view', 'input', 'files']);
  const fileAttempt = await f.offer({ permissions: ['files'], fileOnly: true });
  assert.equal(f.state().activeFileSession, undefined);
  assert.equal(f.lastClose().id, fileAttempt);
  const id = await f.offer();
  assert.equal(f.state().active.id, id);
  assert.equal(f.state().active.secureDesktop, true);
  assert.equal(f.events.find(({ type, id: session }) => type === 'host-offer' && session === id).secureDesktop, true);
  assert.equal(f.ipc('remote:established', id), true);
  assert.equal(f.inputStarts(), 0);
  assert.equal(f.canInput(id), false);
  await assert.rejects(async () => f.ipc('remote:capture-request', { id }), /未授权屏幕共享/);
  assert.equal(f.consentCount(), 0);

  f.unlockWindows();
  assert.equal(f.state().active.id, id);
  assert.equal(f.state().active.secureDesktop, false);
  assert.equal(f.canInput(id), true);
  f.close();
});

test('an explicit lock-screen preference opt-out still rejects a new connection', async () => {
  const f = fixture();
  f.trustController(['view', 'input']);
  f.ipc('remote:preferences', { keepSessionOnLock: false });
  f.lockWindows();
  const id = await f.offer();
  assert.equal(f.state().active, undefined);
  assert.deepEqual(f.lastClose(), { id, reason: 'windows-locked' });
});

test('boot profile contains only the identity and current desktop grants', () => {
  const f = fixture();
  const profile = {
    id: f.host.id, key: 'fixture-signing-key', origin: 'https://fixture.test', name: 'Fixture', startupDisplay: '101',
    contactsByOrigin: { 'https://fixture.test': { [f.viewer.id]: 'Private alias' } },
    trustedHosts: { [f.viewer.id]: { windowsPassword: 'fixture-only' } },
    trustedControllers: { [f.viewer.id]: { permissions: ['view', 'input', 'clipboard', 'files'] } }
  };
  const boot = JSON.parse(f.bootProfileProjection(profile));
  assert.deepEqual(Object.keys(boot).sort(), ['id', 'key', 'name', 'origin', 'startupDisplay', 'trustedControllers']);
  assert.deepEqual(boot.trustedControllers[f.viewer.id], { permissions: ['view', 'input'] });
  assert.equal(f.bootProfileProjection({ ...profile, keepSessionOnLock: false }), '');
  assert.equal(f.bootProfileProjection({ ...profile, startupDisplay: null }), '');
  assert.equal(f.bootProfileProjection({ ...profile, trustedControllers: {} }), '');
});

test('a verified control session starts the native input helper before the first command', async () => {
  const f = fixture();
  f.trustController(['view', 'input']);
  const viewer = await f.offer({ permissions: ['view'] });
  assert.equal(f.ipc('remote:established', viewer), true);
  assert.equal(f.inputStarts(), 0);
  f.close();

  const controller = await f.offer();
  assert.equal(f.inputStarts(), 0);
  assert.equal(f.ipc('remote:established', controller), true);
  assert.equal(f.ipc('remote:established', controller), true);
  assert.equal(f.inputStarts(), 1);
  assert.deepEqual(f.writtenInput, []);
  assert.equal(f.ipc('remote:input', { id: controller, event: { type: 'relbutton', button: 0, down: true } }), true);
  f.close();
  assert.deepEqual(f.writtenInput, ['relbutton|0|1\n', 'release\n']);
});

test('a first consent is scoped, remembered connections skip the dialog, and revocation closes desktop and file rooms', async () => {
  const f = fixture();
  const unauthorized = await f.offer();
  assert.equal(f.state().active, undefined);
  assert.deepEqual(f.lastClose(), { id: unauthorized, reason: 'authorization-revoked' });
  assert.equal(f.consentCount(), 0);

  const secret = randomBytes(16);
  f.setCode(secret);
  f.confirmations.push({ response: 2, checkboxChecked: true }, { response: 1 });
  const first = await f.offer({ secret, permissions: ['view', 'input', 'files'] });
  assert.equal(f.state().active.authorized, true);
  assert.deepEqual(f.saved().trustedControllers[f.viewer.id].permissions, ['view', 'input', 'files']);
  assert.equal(f.consentCount(), 2);
  f.close();
  const remembered = await f.offer({ permissions: ['view', 'input', 'clipboard'] });
  assert.notEqual(remembered, first);
  assert.deepEqual(Array.from(f.state().active.permission), ['view', 'input']);
  assert.equal(f.consentCount(), 2);
  const files = await f.offer({ fileOnly: true, permissions: ['files'] });
  assert.equal(f.state().activeFileSession.id, files);
  f.ipc('remote:forget', { peer: f.viewer.id });
  assert.equal(f.state().active, undefined);
  assert.equal(f.state().activeFileSession, undefined);
  assert.equal(f.saved().trustedControllers[f.viewer.id], undefined);
  assert.equal(f.events.filter(({ type }) => type === 'closed').length, 3);
  assert.deepEqual(f.lastClose(), { id: files, reason: 'authorization-revoked' });
  const retry = await f.offer();
  assert.deepEqual(f.lastClose(), { id: retry, reason: 'authorization-revoked' });
});

test('a file-only denial removes file permission, while a desktop revocation removes one-click trust', async () => {
  const f = fixture();
  const grant = { remembered: true, permissions: ['view', 'input', 'files'], authorizedPermissions: ['view', 'input', 'files'] };
  f.trustHost(f.viewer.id, grant);
  const files = f.ipc('remote:open', { peer: f.viewer.id, pin: '', permissions: ['files'] });
  await f.peerSignal('close', files.id, { reason: 'authorization-revoked' });
  assert.equal(f.state().activeFileSession, undefined);
  assert.deepEqual(f.saved().trustedHosts[f.viewer.id].authorizedPermissions, ['view', 'input']);
  assert.throws(() => f.ipc('remote:open', { peer: f.viewer.id, pin: '', permissions: ['files'] }), /长期授权/);
  const desktop = f.ipc('remote:open', { peer: f.viewer.id, pin: '', permissions: ['view', 'input'] });
  await f.peerSignal('close', desktop.id, { reason: 'authorization-revoked' });
  assert.equal(f.state().active, undefined);
  assert.equal(f.saved().trustedHosts[f.viewer.id], undefined);
  assert.throws(() => f.ipc('remote:open', { peer: f.viewer.id, pin: '', permissions: ['view'] }), /配对码/);
});

test('only remembered authorized desktop offers hand verified startup limits to the host renderer', async () => {
  const f = fixture();
  const preset = { width: 1280, height: 720, fps: 60, bitrateKbps: 4000 };
  const hostOffer = () => f.events.findLast(({ type }) => type === 'host-offer');
  await f.offer({ initialQuality: preset });
  assert.equal(hostOffer(), undefined);

  const secret = randomBytes(16);
  f.setCode(secret);
  f.confirmations.push({ response: 2, checkboxChecked: true }, { response: 1 });
  const paired = await f.offer({ permissions: ['view', 'input', 'files'], secret, initialQuality: preset });
  assert.equal(hostOffer().id, paired);
  assert.equal(hostOffer().initialQuality, undefined);
  f.close();

  const remembered = await f.offer({ permissions: ['view'], initialQuality: { ...preset, hdr: true } });
  assert.equal(hostOffer().id, remembered);
  assert.deepEqual(hostOffer().initialQuality, preset);
  assert.deepEqual(Array.from(hostOffer().permissions), ['view']);
  f.close();

  const malformed = await f.offer({ initialQuality: { ...preset, fps: 9999 } });
  assert.equal(hostOffer().id, malformed);
  assert.equal(hostOffer().initialQuality, undefined);
  f.close();

  const file = await f.offer({ fileOnly: true, permissions: ['files'], initialQuality: preset });
  assert.equal(hostOffer().id, file);
  assert.equal(hostOffer().initialQuality, undefined);
  f.ipc('remote:forget', { peer: f.viewer.id });
  await f.offer({ initialQuality: preset });
  assert.equal(hostOffer().id, file);
  assert.equal(f.lastClose().reason, 'authorization-revoked');
});

test('Windows signs the stored limits for the current host and omits them during first consent or auto quality', () => {
  const f = fixture();
  const preset = { width: 1280, height: 720, fps: 60, bitrateKbps: 4000 };
  f.setQuality({ ...preset, hdr: true });
  const send = (pin) => {
    const call = f.ipc('remote:open', { peer: f.viewer.id, pin, permissions: ['view'], audioMode: 'silent' });
    f.ipc('remote:signal', { id: call.id, kind: 'offer', payload: { sdp, initialQuality: { ...preset, fps: 30 } } });
    const { message } = f.outgoing.findLast((entry) => entry.message?.kind === 'offer');
    assert.equal(message.session, call.id);
    f.close();
    return JSON.parse(Buffer.from(message.body, 'base64url'));
  };
  assert.equal(send(randomBytes(16).toString('base64url')).initialQuality, undefined);
  f.trustHost(f.viewer.id, { remembered: true, permissions: ['view'] });
  assert.deepEqual(send('').initialQuality, preset);
  f.setQuality({ width: 0, height: 0, fps: 0, bitrateKbps: 0 });
  assert.equal(send('').initialQuality, undefined);
});

test('the signed startup receipt requires the same offer and a usable capture', async () => {
  const f = fixture();
  const quality = { width: 1280, height: 720, fps: 60, bitrateKbps: 4000 };
  const secret = randomBytes(16);
  f.setCode(secret);
  f.confirmations.push({ response: 2, checkboxChecked: true });
  const signal = (id, payload) => f.ipc('remote:signal', { id, kind: 'answer', payload: { sdp, ...payload } });
  const answer = () => JSON.parse(Buffer.from(f.outgoing.findLast(({ message }) => message?.kind === 'answer').message.body, 'base64url'));

  const first = await f.offer({ secret, initialQuality: quality });
  assert.equal(signal(first, { initialQualityApplied: quality }).initialQualityApplied, false);
  assert.equal(answer().initialQualityApplied, undefined);
  f.close();

  const refused = await f.offer({ initialQuality: quality, cursorOverlay: true });
  f.attachCapture('capture-a', { capturing: () => false, usable: () => false, stop() {} });
  assert.equal(signal(refused, { initialQualityApplied: quality, cursorOverlay: true, startupCaptureToken: 'capture-a' }).initialQualityApplied, false);
  assert.equal(answer().initialQualityApplied, undefined);
  f.close();

  const mismatched = await f.offer({ initialQuality: { ...quality, fps: 30 } });
  assert.equal(signal(mismatched, { initialQualityApplied: quality }).initialQualityApplied, false);
  assert.equal(answer().initialQualityApplied, undefined);
  f.close();

  const accepted = await f.offer({ initialQuality: quality, cursorOverlay: true });
  f.attachCapture('capture-b', { capturing: () => true, usable: () => true, stop() {} });
  assert.equal(signal(accepted, { initialQualityApplied: quality, cursorOverlay: true, startupCaptureToken: 'capture-b' }).initialQualityApplied, true);
  assert.deepEqual(answer().initialQualityApplied, quality);
  f.close();
});

test('the controller admits a startup receipt only for the authorized offer carrying those limits', async () => {
  const f = fixture();
  const quality = { width: 1280, height: 720, fps: 60, bitrateKbps: 4000 };
  f.trustHost(f.viewer.id, { remembered: true, permissions: ['view'] });
  for (const applied of [undefined, { ...quality, fps: 30 }, quality]) {
    f.setQuality(quality);
    const call = f.ipc('remote:open', { peer: f.viewer.id, pin: '', permissions: ['view'], audioMode: 'silent' });
    f.ipc('remote:signal', { id: call.id, kind: 'offer', payload: { sdp } });
    await f.peerSignal('answer', call.id, { sdp, directOnly: true, permissions: ['view'], remembered: true, initialQualityApplied: applied });
    const event = f.events.findLast(({ type }) => type === 'answer');
    assert.equal(event.id, call.id);
    assert.deepEqual(event.initialQualityApplied, applied === quality ? quality : undefined);
    f.close();
  }
});

test('capture rate control requires the current authorized desktop and capture token', async () => {
  const f = fixture();
  const secret = randomBytes(16);
  f.setCode(secret);
  f.confirmations.push({ response: 2, checkboxChecked: true });
  const session = await f.offer({ secret });
  const changes = [];
  f.attachCapture('current-token', { setFrameRate: (rate) => { changes.push(rate); return true; }, stop() {} });
  const setRate = (id, token, fps) => f.ipc('remote:native-capture-rate', { id, token, fps });
  assert.equal(setRate('previous-room', 'current-token', 120), false);
  assert.equal(setRate(session, 'old-token', 120), false);
  assert.equal(setRate(session, 'current-token', 120), true);
  f.ipc('remote:forget', { peer: f.viewer.id });
  assert.equal(setRate(session, 'current-token', 144), false);
  assert.deepEqual(changes, [120]);
});

test('a negotiated cursor capture can reopen only on the committed display of the authorized session', async () => {
  const starts = [];
  let firstReopenedFrame;
  const reopened = new Promise((resolve) => { firstReopenedFrame = resolve; });
  const f = fixture((options) => {
    starts.push(options);
    return { configured: Promise.resolve(true), started: starts.length === 1 ? Promise.resolve(true) : reopened,
      capturing: options.available,
      usable: options.available, stop() {}, displayColor: () => ({}) };
  });
  const secret = randomBytes(16);
  f.setCode(secret);
  f.confirmations.push({ response: 2, checkboxChecked: true });
  const id = await f.offer({ secret, cursorOverlay: true });
  const nativeToken = randomUUID();
  const reopenedToken = randomUUID();
  const startCapture = (display, token = nativeToken) => f.ipc('remote:native-capture-start', { id, token, display });
  assert.equal(await startCapture('101'), false);
  const answer = f.ipc('remote:signal', { id, kind: 'answer', payload: { sdp, cursorOverlay: true } });
  assert.equal(answer.cursorOverlay, true);
  assert.equal(starts.length, 0);
  assert.equal(f.ipc('remote:established', id), true);
  assert.equal((await startCapture('101')).width, 1920);
  const session = f.state().active;
  session.switchCapture = { display: '202', expires: performance.now() + 1000 };
  assert.equal(f.ipc('remote:switch-display', { id, display: '202' }).current, '202');
  assert.equal(starts[0].available(), false);
  f.ipc('remote:native-capture-stop', { id, token: nativeToken });
  assert.equal(await startCapture(), false);
  assert.equal(await startCapture('101'), false);
  session.restartPending = true;
  assert.equal(await startCapture('202'), false);
  session.restartPending = false;
  let reopenedCapture;
  const reopening = startCapture('202', reopenedToken).then((capture) => { reopenedCapture = capture; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reopenedCapture, undefined);
  firstReopenedFrame(true);
  await reopening;
  assert.equal(reopenedCapture.width, 1920);
  assert.equal(starts.length, 2);
  assert.equal(starts[1].bounds.x, 1920);
  assert.equal(f.ipc('remote:native-capture-stop', { id, token: nativeToken }), false);
  assert.equal(starts[1].available(), true);
  f.ipc('remote:forget', { peer: f.viewer.id });
  assert.equal(starts[1].available(), false);
  assert.equal(await startCapture('202'), false);
});

test('an authorized first capture can answer before its first frame without acknowledging unapplied limits', async () => {
  const f = fixture((options) => ({ configured: Promise.resolve(true), started: new Promise(() => {}),
    capturing: options.available, usable: () => false, stop() {}, displayColor: () => ({}) }));
  const secret = randomBytes(16);
  f.setCode(secret);
  f.confirmations.push({ response: 2, checkboxChecked: true });
  await f.offer({ secret });
  f.close();

  const quality = { width: 1280, height: 720, fps: 60, bitrateKbps: 4000 };
  const id = await f.offer({ initialQuality: quality, cursorOverlay: true });
  const token = randomUUID();
  assert.equal((await f.ipc('remote:native-capture-start', { id, token })).width, 1920);
  const sent = f.ipc('remote:signal', { id, kind: 'answer', payload: {
    sdp, cursorOverlay: true, startupCaptureToken: token, initialQualityApplied: quality
  } });
  assert.equal(sent.cursorOverlay, true);
  assert.equal(sent.initialQualityApplied, false);
  const answer = f.outgoing.findLast(({ message }) => message?.kind === 'answer');
  const body = JSON.parse(Buffer.from(answer.message.body, 'base64url'));
  assert.equal(body.cursorOverlay, true);
  assert.equal(body.initialQualityApplied, undefined);
  f.ipc('remote:forget', { peer: f.viewer.id });
  assert.equal(await f.ipc('remote:native-capture-start', { id, token }), false);
});

test('a recoverable signaling loss also ends the independent file room', () => {
  const f = fixture();
  f.trustHost(f.viewer.id, { remembered: true, permissions: ['view', 'files'] });
  const files = f.ipc('remote:open', { peer: f.viewer.id, pin: '', permissions: ['files'] });
  f.dropSignal();
  assert.equal(f.state().activeFileSession, undefined);
  assert.equal(f.events.findLast(({ type }) => type === 'closed').id, files.id);
});

test('remembered trusted offers start directly on the controller preferred monitor and persist switched monitors', async () => {
  const f = fixture();
  const hostOffer = () => f.events.findLast(({ type }) => type === 'host-offer');
  const secret = randomBytes(16);
  f.setCode(secret);
  f.confirmations.push({ response: 2, checkboxChecked: true });
  // First-time pairing ignores preferredDisplay and stays on host default selectedDisplay ('101').
  const paired = await f.offer({ secret, preferredDisplay: '202' });
  assert.equal(hostOffer().id, paired);
  assert.equal(hostOffer().display, '101');
  f.close();

  // Trusted reconnect carrying preferredDisplay='202' starts Frame #1 directly on '202'.
  const directPreferred = await f.offer({ preferredDisplay: '202' });
  assert.equal(hostOffer().id, directPreferred);
  assert.equal(hostOffer().display, '202');
  f.close();

  // Unknown/unplugged preferredDisplay falls back cleanly to host default '101'.
  const missing = await f.offer({ preferredDisplay: '999' });
  assert.equal(hostOffer().id, missing);
  assert.equal(hostOffer().display, '101');
  // Switching monitor during a trusted session persists controller preferredDisplay on the host.
  const session = f.state().active;
  session.switchCapture = { display: '202', expires: performance.now() + 1000 };
  assert.equal(f.ipc('remote:switch-display', { id: missing, display: '202' }).current, '202');
  assert.equal(f.saved().trustedControllers[f.viewer.id].preferredDisplay, '202');
  f.close();

  // Subsequent trusted reconnect even without an explicit offer preferredDisplay restores host-remembered '202'.
  const hostRemembered = await f.offer();
  assert.equal(hostOffer().id, hostRemembered);
  assert.equal(hostOffer().display, '202');
  f.close();
});

test('switching monitors centers an off-screen OS cursor onto the new monitor only when input is permitted', async () => {
  const host = identity();
  const viewer = identity();
  const handlers = new Map();
  const writtenInputs = [];
  let cursorPoint = { x: 100, y: 100 }; // inside display '101' (0..1920), outside '202' (1920..3840)
  const win = {
    isDestroyed: () => false, isFocused: () => true, flashFrame() {},
    webContents: { mainFrame: {}, setBackgroundThrottling() {}, send() {} }
  };
  const electron = {
    app: {
      getPath: () => 'unused', commandLine: { getSwitchValue: () => '', appendSwitch() {} },
      requestSingleInstanceLock: () => true, whenReady: () => new Promise(() => {}), on() {}
    },
    dialog: { showMessageBox: () => Promise.resolve({ response: 2, checkboxChecked: true }) },
    Notification: { isSupported: () => false },
    globalShortcut: { unregister() {} },
    safeStorage: { encryptString: (value) => value },
    protocol: { registerSchemesAsPrivileged() {} },
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    screen: {
      getAllDisplays: () => ['101', '202'].map((id, index) => ({ id, scaleFactor: 1,
        bounds: { x: index * 1920, y: 0, width: 1920, height: 1080 }, size: { width: 1920, height: 1080 } })),
      dipToScreenRect: (_window, bounds) => bounds,
      getCursorScreenPoint: () => cursorPoint
    }
  };
  const data = { host, viewer, win };
  const script = new vm.Script(source + `
    win = data.win;
    win.webContents.mainFrame.url = DISPLAY_URI;
    privateKey = data.host.key;
    profile = { id: data.host.id, origin: 'https://fixture.test', trustedHosts: {}, trustedControllers: {
      [data.viewer.id]: { permissions: ['view', 'input'] }
    } };
    selectedDisplay = '101';
    allowHosting = ready = true;
    ws = { readyState: 1, send() {} };
    inputHelper = { killed: false, kill() {}, stdin: { destroyed: false, writable: true, writableLength: 0, write(chunk) { data.onInput(chunk); return true; }, end() {} } };
    bindIpc();
    data.receive = receiveSignal;
    data.state = () => ({ active });
    data.close = closeSession;
  `);
  data.onInput = (chunk) => writtenInputs.push(String(chunk).trim());
  script.runInNewContext({
    require(name) {
      if (name === 'electron') return electron;
      if (name === 'ws') return { OPEN: 1 };
      if (name === 'node:fs') return { existsSync: () => false, writeFileSync() {}, renameSync() {} };
      if (name === './file-transfer') return { FileTransfer: class { async close() {} } };
      return name.startsWith('.') ? require(path.resolve(appDir, name)) : require(name);
    },
    __dirname: appDir, data, process: { platform: 'win32', env: {} }, Buffer, AbortController, performance,
    setTimeout, clearTimeout, setInterval, clearInterval
  });
  const ipc = (name, value) => handlers.get(name)({ sender: win.webContents, senderFrame: win.webContents.mainFrame }, value);
  const id = randomBytes(16).toString('base64url');
  const body = Buffer.from(JSON.stringify({ issuedAt: Date.now(), directOnly: true, sdp, permissions: ['view', 'input'] })).toString('base64url');
  const sig = sign(null, Buffer.from(['uu-signal-v1', viewer.id, host.id, 'offer', id, body].join('\n')), viewer.key).toString('base64url');
  await data.receive(viewer.id, { kind: 'offer', session: id, body, signature: sig });
  ipc('remote:established', id);
  const session = data.state().active;
  // Switch 101 -> 202 with cursor outside 202 (at 100,100) => centers cursor onto 202 (1920 + 960 = 2880, 540).
  session.switchCapture = { display: '202', expires: performance.now() + 1000 };
  ipc('remote:switch-display', { id, display: '202' });
  assert.equal(writtenInputs.length, 1);
  assert.match(writtenInputs[0], /^move\|2879\|539$|^move\|2880\|540$/);
  // Switch 202 -> 101 while cursor is ALREADY inside 101 (at 100,100) => does not yank cursor.
  session.switchCapture = { display: '101', expires: performance.now() + 1000 };
  ipc('remote:switch-display', { id, display: '101' });
  assert.equal(writtenInputs.length, 1);
  // View-only override cannot move host cursor even when switching to 202 while off-screen.
  ipc('remote:view-only', { id, enabled: true });
  session.switchCapture = { display: '202', expires: performance.now() + 1000 };
  ipc('remote:switch-display', { id, display: '202' });
  assert.equal(writtenInputs.length, 1);
  data.close();
});

test('a server device revocation ends both rooms even when the file notice arrives first', () => {
  const f = fixture();
  f.trustHost(f.viewer.id, { remembered: true, permissions: ['view', 'input', 'files'] });
  const desktop = f.ipc('remote:open', { peer: f.viewer.id, pin: '', permissions: ['view', 'input'] });
  const files = f.ipc('remote:open', { peer: f.viewer.id, pin: '', permissions: ['files'] });
  f.end(files.id, 'device-revoked');
  f.end(desktop.id, 'device-revoked');
  assert.equal(f.state().active, undefined);
  assert.equal(f.state().activeFileSession, undefined);
  assert.equal(f.state().controllerRecovery, undefined);
  assert.equal(f.saved().trustedHosts[f.viewer.id], undefined);
  assert.deepEqual(f.events.filter(({ type }) => type === 'closed').map(({ id }) => id), [files.id, desktop.id]);
});
