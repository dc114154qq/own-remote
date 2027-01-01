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

function fixture(nativeWorker, hdrWorker, prepareNativeDesktop) {
  const host = identity();
  const viewer = identity();
  const handlers = new Map();
  const events = [];
  const outgoing = [];
  const writtenInput = [];
  let inputStarts = 0;
  const displayIds = ['101', '202'];
  const confirmations = [];
  let saved;
  let consentCount = 0;
  let curtain;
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
  const script = new vm.Script(source + `
    win = data.win;
    win.webContents.mainFrame.url = DISPLAY_URI;
    privateKey = data.host.key;
    profile = { id: data.host.id, origin: 'https://fixture.test', preventSleep: false, trustedHosts: {}, trustedControllers: {} };
    selectedDisplay = '101';
    allowHosting = ready = true;
    ws = { readyState: 1, send: (value) => data.outgoing.push(JSON.parse(value)) };
    bindIpc();
    data.setSignalRtt = (ms) => { signalingRttMs = ms; };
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
    data.refreshStandby = refreshDesktopStandby;
    data.mayEnumerate = canEnumeratePeerInterfaces;
    data.end = handleServerSessionEnd;
    data.dropSignal = () => closeAfterSignalingLoss('offline', true);
    data.state = () => ({ active, activeFileSession, hostRecovery, controllerRecovery });
    data.lockWindows = () => onWindowsLocked();
    data.unlockWindows = () => resumeHosting(false);
    data.trustController = (permissions) => { profile.trustedControllers[data.viewer.id] = { permissions }; };
    data.canInput = (id, allowSecureAttention) => canHostInput(id, allowSecureAttention);
    data.bootProfileProjection = bootProfileProjection;
    data.setVirtualDisplayAllowed = (allowed) => { profile.virtualDisplayAllowed = allowed; };
    data.setPrivacy = (settings) => { profile.privacySettings = settings; };
    data.privacyEnabled = () => privacyScreen?.enabled === true;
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
          if (args[0] === '--privacy-curtain') {
            const child = new EventEmitter();
            child.exitCode = child.signalCode = null;
            child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
            child.stdin = Object.assign(new EventEmitter(), { end() { child.kill(); } });
            child.kill = () => { child.exitCode = 0; child.emit('close', 0); };
            curtain = child;
            queueMicrotask(() => child.stdout.emit('data', 'ready\n'));
            return child;
          }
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
      if (name === './hdr-media' && hdrWorker) return { startHdrMedia: hdrWorker };
      if (name === 'node:fs') return { existsSync: () => Boolean(nativeWorker || hdrWorker),
        writeFileSync: (_target, value) => { saved = JSON.parse(value); }, renameSync() {} };
      if (name === './native-capture' && nativeWorker) return { openNativeCapture: nativeWorker, prepareNativeDesktop };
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
  async function offer({ fastSignaling, permissions = ['view', 'input'], secret, fileOnly = false, initialQuality, initialHdr, cursorOverlay, preferredDisplay } = {}) {
    const id = randomBytes(16).toString('base64url');
    const text = fileOnly ? `v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 ${fingerprint}\r\n` : sdp;
    await peerSignal('offer', id, { fastSignaling, issuedAt: Date.now(), directOnly: true, sdp: text, permissions, initialQuality, initialHdr, cursorOverlay,
      preferredDisplay, proof: secret && data.proof(secret, id) });
    return id;
  }
  const lastClose = () => {
    const message = outgoing.findLast(({ message }) => message?.kind === 'close')?.message;
    return message && { id: message.session, ...JSON.parse(Buffer.from(message.body, 'base64url')) };
  };
  return { ...data, ipc, events, offer, peerSignal, lastClose, confirmations, curtain: () => curtain,
    consentCount: () => consentCount, saved: () => saved, writtenInput, inputStarts: () => inputStarts };
}

test('live HDR updates require the active request and an approved screen on the same route', async () => {
  const f = fixture();
  const secret = randomBytes(16);
  f.setCode(secret);
  f.confirmations.push({ response: 2, checkboxChecked: true });
  const id = await f.offer({ secret });
  f.ipc('remote:signal', { id, kind: 'answer', payload: { sdp } });
  assert.equal(f.ipc('remote:established', id), true);
  const session = f.state().active;
  const request = randomBytes(16).toString('base64url');
  const quality = { hdr: true, width: 1920, height: 1080, fps: 60, bitrateKbps: 8000 };
  const sources = [];
  let stopped = false;
  session.hdrMedia = { request, quality, maxHeight: 1440, relay: false, display: '101',
    worker: { switchSource(source) { sources.push(source); return true; }, stop() { stopped = true; } } };
  const update = (fields) => f.ipc('remote:hdr-media-update', { id, request, quality, ...fields });
  assert.equal(update({ request: 'stale' }), false);
  assert.equal(update({ quality: { ...quality, hdr: false } }), false);
  assert.throws(() => f.ipc('remote:switch-display', { id, display: '202' }));
  assert.equal(sources.length, 0);
  session.switchCapture = { display: '202', expires: performance.now() + 1000 };
  assert.equal(f.ipc('remote:switch-display', { id, display: '202' }).hdrRequest, request);
  assert.equal(sources[0].x, 2880);
  assert.equal(update({ quality: { ...quality, fps: 30 } }), true);
  assert.equal(sources[1].fps, 30);
  assert.equal(sources[1].x, 2880);
  session.restartPending = true;
  assert.equal(update({}), false);
  assert.equal(stopped, true);
  assert.equal(sources.length, 2);
  f.close();
});

test('device login reserves no desktop and promotion rechecks the pin, challenge and current permissions', async () => {
  const loginSdp = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 ' + fingerprint + '\r\n';
  for (const outcome of ['unknown', 'media', 'not-ready', 'fingerprint', 'nonce', 'forgotten', 'cancel', 'expired', 'locked', 'promote']) {
    const f = fixture();
    const loginId = randomBytes(16).toString('base64url');
    if (outcome !== 'unknown') f.trustController(['view', 'input']);
    const login = { permissions: [], directOnly: true, deviceLogin: true, issuedAt: Date.now(),
      sdp: outcome === 'media' ? sdp : loginSdp };
    await f.peerSignal('offer', loginId, login);
    assert.equal(f.state().active, undefined);
    assert.equal(f.canInput(loginId), false);
    assert.equal(f.consentCount(), 0);
    assert.equal(f.events.some(({ type }) => type === 'host-offer'), false);
    const offers = () => f.events.filter(({ type }) => type === 'login-offer');
    if (['unknown', 'media'].includes(outcome)) {
      assert.equal(offers().length, 0);
      continue;
    }
    await f.peerSignal('offer', loginId, login);
    assert.equal(offers().length, 1);
    const send = (kind, payload) => f.ipc('remote:login-signal', { id: loginId, kind, payload });
    assert.equal(send('answer', { sdp }), false);
    assert.equal(f.mayEnumerate(), true);
    assert.equal(send('answer', { sdp: loginSdp }), true);
    const answer = JSON.parse(Buffer.from(f.outgoing.at(-1).message.body, 'base64url'));
    assert.equal(answer.deviceLogin, true);
    assert.ok(answer.challenge);
    if (outcome !== 'not-ready') assert.equal(send('connected'), true);
    if (outcome === 'cancel') await f.peerSignal('close', loginId, {});
    if (outcome === 'expired') f.end(loginId, 'expired');
    if (outcome === 'locked') f.lockWindows();
    if (outcome === 'forgotten') f.ipc('remote:forget', { peer: f.viewer.id });
    if (outcome === 'promote') f.trustController(['view']);
    const session = randomBytes(16).toString('base64url');
    const activate = { loginId, loginChallenge: outcome === 'nonce' ? 'wrong' : answer.challenge,
      permissions: ['view', 'input'], directOnly: true, issuedAt: Date.now(),
      sdp: outcome === 'fingerprint' ? sdp.replace(fingerprint, fingerprint.replace('EF', 'AB')) : sdp };
    await f.peerSignal('offer', session, activate);
    if (outcome === 'promote') {
      assert.deepEqual([...f.state().active.permission], ['view']);
      assert.equal(f.events.find(({ type }) => type === 'host-offer').loginId, loginId);
      f.close();
      await f.peerSignal('offer', randomBytes(16).toString('base64url'), activate);
    }
    assert.equal(f.state().active, undefined, outcome);
    assert.equal(f.inputStarts(), 0);
    send('close');
  }
});

test('login prewarms one GPU source but capture requires desktop authorization and the original display', async () => {
  for (const outcome of ['connect', 'cancel', 'changed', 'revoked']) {
    const actions = [];
    const child = {};
    const f = fixture(options => {
      assert.equal(options.prepared, child);
      actions.push('start');
      return { started: Promise.resolve(true), capturing: options.available, displayColor: () => ({}),
        stop() { actions.push('finish'); } };
    }, undefined, () => {
      actions.push('prepare');
      return { ready: () => true, take: () => child, stop() { actions.push('cancel'); } };
    });
    f.trustController(['view']);
    const loginId = randomBytes(16).toString('base64url');
    const loginSdp = 'v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:sha-256 ' + fingerprint + '\r\n';
    await f.peerSignal('offer', loginId, { deviceLogin: true, issuedAt: Date.now(), directOnly: true,
      permissions: [], sdp: loginSdp });
    const send = (kind, payload) => f.ipc('remote:login-signal', { id: loginId, kind, payload });
    assert.equal(f.mayEnumerate(), true);
    assert.equal(send('answer', { sdp: loginSdp }), true);
    const loginChallenge = JSON.parse(Buffer.from(f.outgoing.at(-1).message.body, 'base64url')).challenge;
    assert.deepEqual(actions, []);
    assert.equal(send('connected'), true);
    assert.equal(await f.ipc('remote:native-capture-start', { id: loginId, token: randomUUID() }), false);
    assert.deepEqual(actions, ['prepare']);
    if (outcome === 'cancel') await f.peerSignal('close', loginId, {});
    else if (outcome === 'revoked') f.ipc('remote:forget', { peer: f.viewer.id });
    else {
      const id = randomBytes(16).toString('base64url');
      await f.peerSignal('offer', id, { loginId, loginChallenge, permissions: ['view'], issuedAt: Date.now(),
        preferredDisplay: outcome === 'changed' ? '202' : '101', directOnly: true, cursorOverlay: true, sdp });
      const hostOffer = f.events.find(({ type }) => type === 'host-offer');
      assert.equal(hostOffer.nativePrepared, outcome === 'connect');
      if (outcome === 'connect') {
        assert.deepEqual(actions, ['prepare']);
        assert.equal((await f.ipc('remote:native-capture-start', { id, token: randomUUID() })).width, 1920);
      }
      f.close();
    }
    const expected = outcome === 'connect' ? ['prepare', 'start', 'finish'] : ['prepare', 'cancel'];
    if (outcome === 'connect' || outcome === 'changed') {
      expected.push('prepare'); // New idle worker must not start recording after disconnect.
      assert.deepEqual(actions, expected);
      await f.ipc('remote:hosting', { enabled: false });
      expected.push('cancel');
    }
    assert.deepEqual(actions, expected);
  }
});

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

test('short signaling paths attach the screen before answering, slow or unknown paths overlap capture', async () => {
  for (const [rtt, fastSignaling] of [[undefined, true], [25, true], [25, false], [25, undefined], [220, true]]) {
    const f = fixture();
    f.trustController(['view', 'input']);
    f.setSignalRtt(rtt);
    const id = await f.offer({ fastSignaling });
    const offer = f.events.find((event) => event.type === 'host-offer' && event.id === id);
    assert.equal(offer.captureBeforeAnswer, rtt === 25 && fastSignaling === true);
  }
});

test('default ordinary privacy opens before the trusted offer and preserves the capture and input', async () => {
  const f = fixture();
  f.trustController(['view', 'input']);
  f.setPrivacy({ autoStart: true, mode: 'enhanced' });
  const id = await f.offer({ preferredDisplay: '202' });
  const offer = f.events.find((event) => event.type === 'host-offer' && event.id === id);
  assert.equal(offer.privacyActive, true);
  assert.equal(offer.display, '202');
  assert.equal(f.privacyEnabled(), true);
  assert.equal(f.ipc('remote:established', id), true);
  const worker = { stop: () => assert.fail('ordinary privacy must keep the capture track') };
  f.attachCapture(randomUUID(), worker);
  assert.equal(f.ipc('remote:input', { id, event: { type: 'move', x: 0.3, y: 0.3 } }), true);
  assert.equal((await f.ipc('remote:privacy', { id, enabled: false, remotely: true })).enabled, false);
  assert.equal(f.curtain().exitCode, 0);
  assert.equal(f.state().active.nativeCapture.worker, worker);
  f.attachCapture(randomUUID(), { stop() {} });
  f.close();
  await f.offer();
  assert.equal(f.privacyEnabled(), true);
  f.curtain().kill();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.state().active, undefined);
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

test('prepared HDR remains local until the matching signed answer and is stopped on a rejected quality', async () => {
  const quality = { width: 1920, height: 1080, fps: 60, bitrateKbps: 8000, hdr: true };
  const request = { request: 'abcdefghijklmnopqrstuv', maxHeight: 1440 };
  for (const accepted of [false, true]) {
    let stopped = 0;
    const workers = [];
    const f = fixture(undefined, (worker) => {
      workers.push(worker);
      return { stop() { stopped++; }, answer: () => true };
    });
    f.trustController(['view']);
    const id = await f.offer({ permissions: ['view'], initialQuality: quality, initialHdr: request });
    const start = (value) => f.ipc('remote:hdr-media-start', { id, ...request, quality: value, relay: false });
    const offers = () => f.events.filter(({ type }) => type === 'hdr-media-offer');
    assert.equal(workers.length, 1);
    workers[0].offer('local offer');
    assert.equal(offers().length, 0);
    assert.equal(start(quality), false);
    f.ipc('remote:signal', { id, kind: 'answer', payload: { sdp, initialQualityApplied: accepted ? quality : undefined } });
    assert.equal(start({ ...quality, fps: 30 }), false);
    assert.equal(start(quality), accepted);
    assert.equal(offers().length, accepted ? 1 : 0);
    assert.equal(stopped, accepted ? 0 : 1);
    assert.equal(workers.length, 1);
    f.close();
    assert.equal(stopped, 1);
  }
});

test('only a remembered desktop can confirm HDR in the initial signed answer', async () => {
  const f = fixture();
  const hdr = { width: 0, height: 0, fps: 0, bitrateKbps: 0, hdr: true };
  const request = { request: 'abcdefghijklmnopqrstuv', maxHeight: 1440 };
  const hostOffer = () => f.events.findLast(({ type }) => type === 'host-offer');
  const answer = (id, quality) => f.ipc('remote:signal', {
    id, kind: 'answer', payload: { sdp, initialQualityApplied: quality }
  });
  const first = randomBytes(16);
  f.setCode(first);
  f.confirmations.push({ response: 2, checkboxChecked: true });
  const paired = await f.offer({ permissions: ['view'], secret: first, initialQuality: hdr, initialHdr: request });
  assert.equal(hostOffer().initialHdr, undefined);
  assert.equal(answer(paired, hdr).initialQualityApplied, false);
  f.close();

  const rejected = await f.offer({ permissions: ['view'], initialQuality: hdr, initialHdr: { ...request, maxHeight: 4320 } });
  assert.equal(hostOffer().initialHdr, undefined);
  assert.equal(answer(rejected, hdr).initialQualityApplied, false);
  f.close();

  const accepted = await f.offer({ permissions: ['view'], initialQuality: hdr, initialHdr: request });
  assert.deepEqual(hostOffer().initialQuality, hdr);
  assert.deepEqual({ ...hostOffer().initialHdr }, request);
  assert.equal(answer(accepted, hdr).initialQualityApplied, true);
  assert.equal(f.state().active.initialHdrApproved, true);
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
    data.refreshStandby = refreshDesktopStandby;
    data.mayEnumerate = canEnumeratePeerInterfaces;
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

test('native H264 requires an established direct session and compatible SDR settings', async () => {
  const starts = [];
  const prepared = [];
  const f = fixture(undefined, options => {
    starts.push(options);
    return { stop() {}, prepareSource: source => prepared.push(source) };
  });
  const secret = randomBytes(16);
  f.setCode(secret);
  f.confirmations.push({ response: 2, checkboxChecked: true });
  const id = await f.offer({ secret });
  f.ipc('remote:signal', { id, kind: 'answer', payload: { sdp } });
  const request = randomBytes(16).toString('base64url');
  const quality = { width: 2560, height: 1440, fps: 60, bitrateKbps: 8000 };
  const start = (fields = {}) => f.ipc('remote:hdr-media-start',
    { id, request, quality, maxHeight: 1440, relay: false, avc: true, ...fields });
  assert.equal(start(), false);
  assert.equal(f.ipc('remote:established', id), true);
  assert.equal(start({ avc: false }), false);
  assert.equal(start({ maxHeight: 2160 }), false);
  assert.equal(start({ quality: { ...quality, hdr: true } }), false);
  assert.equal(start({ quality: { ...quality, chroma444: true } }), false);
  assert.equal(start({ quality: { ...quality, fps: 121 } }), false);
  assert.equal(starts.length, 0);
  assert.equal(start(), true);
  assert.equal(starts[0].configuration.avc, true);
  starts[0].connected();
  assert.equal(prepared.length, 1);
  assert.equal(prepared[0].x, 2880);
  assert.equal(f.state().active.screen, '101');
  assert.equal(start(), false);
  assert.equal(f.ipc('remote:hdr-media-stop', { id, request }), true);
  for (const fps of [0, 90, 120, 144]) {
    assert.equal(start({ quality: { width: 0, height: 0, fps, bitrateKbps: 0 } }), true);
    const source = starts.at(-1).configuration;
    assert.equal(source.fps, fps || 60);
    assert.equal(source.adaptive, true);
    assert.equal(source.avc, true);
    assert.equal(f.ipc('remote:hdr-media-stop', { id, request }), true);
  }
  f.close();
});

test('standby cannot capture or grant network permissions without a verified session', async () => {
  const actions = [];
  const f = fixture(() => { throw Error('no capture expected'); }, undefined, (_binary, _bounds, _start, standby) => {
    assert.equal(standby, true);
    actions.push('prepare');
    return { ready: () => true, stop() { actions.push('stop'); } };
  });
  f.refreshStandby();
  assert.deepEqual(actions, []);
  f.trustController(['view']);
  f.refreshStandby();
  f.refreshStandby();
  assert.deepEqual(actions, ['prepare']);
  assert.equal(f.mayEnumerate(), false);
  const id = await f.offer({ permissions: ['view'], cursorOverlay: true });
  assert.equal(f.events.find(e => e.type === 'host-offer' && e.id === id).coldNative, true);
  assert.equal(f.mayEnumerate(), true);
  f.close();
  assert.equal(f.mayEnumerate(), false);
  f.lockWindows();
  assert.deepEqual(actions, ['prepare', 'stop', 'prepare', 'stop']);
});
