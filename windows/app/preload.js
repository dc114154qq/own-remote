'use strict';

const { contextBridge, ipcRenderer, sharedTexture, webUtils } = require('electron');

let nativeCapture;
let pendingPrivacyCapture;

function captureForToken(token) {
  if (nativeCapture?.token === token) return nativeCapture;
  if (pendingPrivacyCapture?.token === token) return pendingPrivacyCapture;
}

function stopNativeCapture(run, reason) {
  if (!run) return;
  if (nativeCapture === run) {
    nativeCapture = undefined;
    run.sink.srcObject = null;
  } else if (pendingPrivacyCapture === run) pendingPrivacyCapture = undefined;
  else return;
  clearTimeout(run.deadline);
  run.ready(false);
  run.track.stop();
  void run.writer.abort().catch(() => {});
  if (reason) void ipcRenderer.invoke('remote:native-capture-stop', { id: run.id, token: run.token, failed: true }).catch(() => {});
}

sharedTexture?.setSharedTextureReceiver(async ({ importedSharedTexture }, token) => {
  let frame;
  const run = captureForToken(token);
  try {
    if (!run || run.writing || !(run.writer.desiredSize > 0)) return;
    run.writing = true;
    frame = importedSharedTexture.getVideoFrame();
    await run.writer.write(frame);
    if (captureForToken(token) === run) {
      clearTimeout(run.deadline);
      run.ready(true);
    }
  } catch {
    stopNativeCapture(run, true);
  } finally {
    if (frame) {
      frame.close();
      run.writing = false;
    }
    importedSharedTexture.release();
  }
});

ipcRenderer.on('remote:native-capture-readback', async (_event, { token, sequence, timestampUs, width, height, pixels }) => {
  const run = captureForToken(token);
  if (!run) return;
  let frame;
  try {
    frame = new VideoFrame(pixels, { format: 'I420', codedWidth: width, codedHeight: height, timestamp: timestampUs,
      colorSpace: { primaries: 'bt709', transfer: 'bt709', matrix: 'bt709', fullRange: false } });
    await run.writer.write(frame);
    if (captureForToken(token) === run) {
      clearTimeout(run.deadline);
      run.ready(true);
      void ipcRenderer.invoke('remote:native-capture-readback-ack', { id: run.id, token, sequence }).catch(() => {});
    }
  } catch { stopNativeCapture(run, true); }
  finally { frame?.close(); }
});

function prepareNativeCapture(id, privacy = false) {
  if (pendingPrivacyCapture || (!privacy && nativeCapture) || !sharedTexture || typeof MediaStreamTrackGenerator !== 'function') return null;
  const sink = document.getElementById('native-capture-track');
  if (!sink) return null;
  const track = new MediaStreamTrackGenerator({ kind: 'video' });
  const writer = track.writable.getWriter();
  const token = crypto.randomUUID();
  let ready;
  const first = new Promise((resolve) => { ready = resolve; });
  const run = { id, sink, track, writer, token, ready, first, writing: false, bitmaps: new Map() };
  if (privacy) pendingPrivacyCapture = run;
  else {
    nativeCapture = run;
    sink.srcObject = new MediaStream([track]);
  }
  return run;
}

function nativeResult(run, result) {
  const { width, height, hdrDisplay = false, bitsPerColor = 8 } = result;
  return { token: run.token, size: { width, height }, displayColor: { hdrDisplay: hdrDisplay === true, bitsPerColor } };
}

async function startNativeCapture(id, display) {
  const run = prepareNativeCapture(id);
  if (!run) return null;
  const { token } = run;
  run.deadline = setTimeout(() => stopNativeCapture(run, true), 3000);
  try {
    const started = await ipcRenderer.invoke('remote:native-capture-start', { id, token, display });
    if (started && (display === undefined || await run.first) && nativeCapture === run) {
      return nativeResult(run, started);
    }
  } catch { /* Use the existing display track if native capture cannot start. */ }
  stopNativeCapture(run);
  await ipcRenderer.invoke('remote:native-capture-stop', { id, token }).catch(() => {});
  return null;
}

async function privacyCapture(channel, id, value, useNative) {
  const run = useNative ? prepareNativeCapture(id, true) : null;
  let started = false;
  try {
    const route = await ipcRenderer.invoke(channel, { id, ...value, captureToken: run?.token });
    if (!run) return route;
    if (route?.native && pendingPrivacyCapture === run) {
      stopNativeCapture(nativeCapture);
      pendingPrivacyCapture = undefined;
      nativeCapture = run;
      run.sink.srcObject = new MediaStream([run.track]);
      started = true;
      return { ...route, native: nativeResult(run, route.native) };
    }
    return route?.display ? { ...route, native: null } : route;
  } finally {
    if (run && !started) {
      stopNativeCapture(run);
      await ipcRenderer.invoke('remote:native-capture-stop', { id, token: run.token }).catch(() => {});
    }
  }
}

ipcRenderer.on('remote:native-capture-failed', (_event, token) => {
  stopNativeCapture(captureForToken(token));
});
ipcRenderer.on('remote:native-capture-cursor', (_event, { token, sample }) => {
  const run = captureForToken(token);
  if (!run) return;
  run.cursor = sample;
  run.onCursor?.();
});
ipcRenderer.on('remote:native-capture-cursor-bitmap', (_event, { token, bitmap }) => {
  const run = captureForToken(token);
  if (!run || !bitmap?.id) return;
  if (run.bitmaps.has(bitmap.id)) run.bitmaps.delete(bitmap.id);
  else if (run.bitmaps.size >= 32) run.bitmaps.delete(run.bitmaps.keys().next().value);
  run.bitmaps.set(bitmap.id, bitmap);
  if (run.cursor?.bitmapId === bitmap.id) run.onCursor?.();
});

const maxDroppedFiles = 32;
let onFileDrop;

window.addEventListener('drop', (event) => {
  if (!event.isTrusted || !event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  if (!onFileDrop || !event.composedPath().some((node) => node.id === 'session')) return;

  const files = event.dataTransfer.files;
  const filenames = [];
  for (let i = 0; i < Math.min(files.length, maxDroppedFiles); i++) {
    const filename = webUtils.getPathForFile(files[i]);
    if (filename) filenames.push(filename);
  }

  let owner;
  onFileDrop({
    count: filenames.length,
    skipped: files.length - filenames.length,
    takeNext: (session) => {
      if (typeof session !== 'string' || (owner && owner !== session) || !filenames.length) return Promise.resolve(null);
      owner = session;
      return ipcRenderer.invoke('file:drop-send', { session, filename: filenames.shift() });
    }
  });
}, true);

contextBridge.exposeInMainWorld('remote', Object.freeze({
  startNativeCapture,
  setNativeCaptureFrameRate: (value) => ipcRenderer.invoke('remote:native-capture-rate', value),
  readNativeCursor: (token) => nativeCapture && nativeCapture.token === token ? nativeCapture.cursor ?? null : null,
  readNativeCursorBitmap: (token, id) => nativeCapture?.token === token && typeof id === 'string' ? nativeCapture.bitmaps.get(id) ?? null : null,
  watchNativeCursor: (token, callback) => {
    if (nativeCapture?.token !== token || typeof callback !== 'function') return false;
    nativeCapture.onCursor = callback;
    return true;
  },
  stopNativeCapture: (id, token) => {
    if (nativeCapture?.id === id && nativeCapture.token === token) stopNativeCapture(nativeCapture);
    return ipcRenderer.invoke('remote:native-capture-stop', { id, token });
  },
  profile: () => ipcRenderer.invoke('remote:profile'),
  checkUpdate: () => ipcRenderer.invoke('remote:check-update'),
  installUpdate: () => ipcRenderer.invoke('remote:install-update'),
  relayFallback: (enabled) => ipcRenderer.invoke('remote:relay-fallback', enabled),
  turn: (id) => ipcRenderer.invoke('remote:turn', id),
  clientLock: (value) => ipcRenderer.invoke('remote:client-lock', value),
  createDeviceShortcut: (value) => ipcRenderer.invoke('remote:create-device-shortcut', value),
  takeDeviceShortcut: () => ipcRenderer.invoke('remote:take-device-shortcut'),
  cliReady: () => ipcRenderer.invoke('remote:cli-ready'),
  reportControllerFailure: (id, reason) => ipcRenderer.invoke('remote:controller-failure', { id, reason }),
  changeDeviceOrganization: (value) => ipcRenderer.invoke('remote:device-organization', value),
  enroll: (value) => ipcRenderer.invoke('remote:enroll', value),
  list: () => ipcRenderer.invoke('remote:list'),
  signalingProxy: (value) => ipcRenderer.invoke('remote:proxy-config', value),
  testSignalingProxy: (value) => ipcRenderer.invoke('remote:proxy-test', value),
  hosting: (value) => ipcRenderer.invoke('remote:hosting', value),
  preferences: (value) => ipcRenderer.invoke('remote:preferences', value),
  switchDisplay: (id, display) => ipcRenderer.invoke('remote:switch-display', { id, display }),
  setDisplayModesEnabled: (enabled) => ipcRenderer.invoke('remote:display-modes-enabled', enabled),
  sessionScreenModes: (id) => ipcRenderer.invoke('remote:session-screen-modes', id),
  setSessionScreenMode: (request) => ipcRenderer.invoke('remote:session-screen-mode', request),
  setSessionMiniRoute: (id, verified, sequence, generation) =>
    ipcRenderer.invoke('remote:session-mini-route', { id, verified, sequence, generation }),
  setSessionMini: (id, enabled, opacity = 100) => ipcRenderer.invoke('remote:session-mini', { id, enabled, opacity }),
  setSessionMiniOpacity: (id, opacity) => ipcRenderer.invoke('remote:session-mini-opacity', { id, opacity }),
  setPreviewWindowOptions: (value) => ipcRenderer.invoke('remote:preview-window-options', value),
  toggleAllWindows: () => ipcRenderer.invoke('remote:toggle-all-windows'),
  privacy: (id, enabled, remotely, useNative) => privacyCapture('remote:privacy', id, { enabled, remotely }, useNative),
  finishPrivacy: (id, switched, useNative) => privacyCapture('remote:privacy-finish', id, { switched }, useNative),
  downloadPrivacyDriver: () => ipcRenderer.invoke('remote:download-privacy-driver'),
  authorizePrivacyDriver: () => ipcRenderer.invoke('remote:authorize-privacy-driver'),
  privacySettings: (value) => ipcRenderer.invoke('remote:privacy-settings', value),
  setWolRelayAllowed: (allowed) => ipcRenderer.invoke('remote:wol-relay-allowed', allowed),
  wakeRelay: (relayPeer, mac) => ipcRenderer.invoke('remote:wake-relay', { relayPeer, mac }),
  wolDiagnostics: () => ipcRenderer.invoke('remote:wol-diagnostics'),
  serviceStatus: () => ipcRenderer.invoke('remote:service-status'),
  setHostOutputMuteAllowed: (allowed) => ipcRenderer.invoke('remote:host-output-mute-allowed', allowed),
  hostOutputMute: (id, muted, remote, audioWasPresent) =>
    ipcRenderer.invoke('remote:host-output-mute', { id, muted, remote, audioWasPresent }),
  renewHostOutputMute: (id, live, audioPresent) => ipcRenderer.invoke('remote:host-output-mute-renew', { id, live, audioPresent }),
  setVirtualDisplayAllowed: (allowed) => ipcRenderer.invoke('remote:virtual-display-allowed', allowed),
  setHeadlessVirtualDisplay: (enabled) => ipcRenderer.invoke('remote:headless-virtual-display', enabled),
  virtualDisplayState: () => ipcRenderer.invoke('remote:virtual-display-state'),
  virtualDisplayCreate: (spec) => ipcRenderer.invoke('remote:virtual-display-create', spec),
  virtualDisplayRemove: (slot) => ipcRenderer.invoke('remote:virtual-display-remove', slot),
  sessionVirtualDisplay: (value) => ipcRenderer.invoke('remote:session-virtual-display', value),
  setVirtualGamepadAllowed: (allowed) => ipcRenderer.invoke('remote:virtual-gamepad-allowed', allowed),
  gamepadProbe: () => ipcRenderer.invoke('remote:gamepad-probe'),
  gamepadSession: (value) => ipcRenderer.invoke('remote:gamepad-session', value),
  gamepadFrame: (value) => ipcRenderer.invoke('remote:gamepad-frame', value),
  gamepadRelease: (id, seq) => ipcRenderer.invoke('remote:gamepad-release', { id, seq }),
  setDiskMountAllowed: (allowed) => ipcRenderer.invoke('remote:disk-mount-allowed', allowed),
  diskMountProbe: () => ipcRenderer.invoke('remote:disk-mount-probe'),
  diskMountSession: (value) => ipcRenderer.invoke('remote:disk-mount-session', value),
  diskMountReceive: (value) => ipcRenderer.invoke('remote:disk-mount-receive', value),
  diskMountStart: (value) => ipcRenderer.invoke('remote:disk-mount-start', value),
  diskMountUnmount: (value) => ipcRenderer.invoke('remote:disk-mount-unmount', value),
  power: (id, action, request) => ipcRenderer.invoke('remote:power', { id, action, request }),
  windowsSignIn: (id, password) => ipcRenderer.invoke('remote:windows-sign-in', { id, password }),
  windowsPassword: (id, password) => ipcRenderer.invoke('remote:windows-password', { id, password }),
  hostAppsList: () => ipcRenderer.invoke('remote:host-apps-list'),
  hostAppsAdd: () => ipcRenderer.invoke('remote:host-apps-add'),
  hostAppsRemove: (id) => ipcRenderer.invoke('remote:host-apps-remove', id),
  remoteFolderConfig: () => ipcRenderer.invoke('remote:folder-config'),
  chooseRemoteFolder: () => ipcRenderer.invoke('remote:folder-choose'),
  clearRemoteFolder: () => ipcRenderer.invoke('remote:folder-clear'),
  setRemoteFolderRoute: (value) => ipcRenderer.invoke('remote:folder-route', value),
  listRemoteFolder: (value) => ipcRenderer.invoke('remote:folder-list', value),
  offerRemoteFolderFile: (value) => ipcRenderer.invoke('remote:folder-offer', value),
  admitRemoteFolderOffer: (session, id) => ipcRenderer.invoke('remote:folder-admit', { session, id }),
  sessionApps: (id) => ipcRenderer.invoke('remote:session-apps', id),
  launchSessionApp: (id, appId) => ipcRenderer.invoke('remote:session-app-launch', { id, appId }),
  setSessionAppsRoute: (id, verified, sequence, generation) =>
    ipcRenderer.invoke('remote:session-apps-route', { id, verified, sequence, generation }),
  tcpMappings: () => ipcRenderer.invoke('remote:tcp-mappings'),
  tcpMappingAdd: (value) => ipcRenderer.invoke('remote:tcp-mapping-add', value),
  tcpMappingRemove: (id) => ipcRenderer.invoke('remote:tcp-mapping-remove', id),
  tcpMapSession: (value) => ipcRenderer.invoke('remote:tcp-map-session', value),
  tcpMapReceive: (value) => ipcRenderer.invoke('remote:tcp-map-receive', value),
  tcpMapSent: (value) => ipcRenderer.invoke('remote:tcp-map-sent', value),
  tcpMapListen: (value) => ipcRenderer.invoke('remote:tcp-map-listen', value),
  tcpMapStop: (value) => ipcRenderer.invoke('remote:tcp-map-stop', value),
  saveMacs: (peer, macs) => ipcRenderer.invoke('remote:save-macs', { peer, macs }),
  wake: (peer, mac) => ipcRenderer.invoke('remote:wake', { peer, mac }),
  pin: () => ipcRenderer.invoke('remote:pin'),
  open: (value) => ipcRenderer.invoke('remote:open', value),
  audioMode: (value) => ipcRenderer.invoke('remote:audio-mode', value),
  sessionVideoQuality: (value) => ipcRenderer.invoke('remote:session-video-quality', value),
  keyMapping: (value) => ipcRenderer.invoke('remote:key-mapping', value),
  saveLocalShortcuts: (value) => ipcRenderer.invoke('remote:local-shortcuts', value),
  established: (id) => ipcRenderer.invoke('remote:established', id),
  close: (id) => ipcRenderer.invoke('remote:close', id),
  forget: (value) => ipcRenderer.invoke('remote:forget', value),
  restoreDevice: (value) => ipcRenderer.invoke('remote:restore-device', value),
  saveDevice: (value) => ipcRenderer.invoke('remote:save-device', value),
  copyDeviceId: () => ipcRenderer.invoke('remote:copy-device-id'),
  requestCapture: (id, display, purpose) => ipcRenderer.invoke('remote:capture-request', { id, display, purpose }),
  abandonCapture: (id, display, purpose) => ipcRenderer.invoke('remote:capture-abandon', { id, display, purpose }),
  signal: (id, kind, payload) => ipcRenderer.invoke('remote:signal', { id, kind, payload }),
  input: (id, event) => ipcRenderer.invoke('remote:input', { id, event }),
  inputTrackpad: (id, display, moves) => ipcRenderer.invoke('remote:input-trackpad', { id, display, moves }),
  confirmPreviewCapture: (value) => ipcRenderer.invoke('remote:preview-capture-confirm', value),
  setPreviewInput: (value) => ipcRenderer.invoke('remote:preview-input-bind', value),
  previewInput: (value) => ipcRenderer.invoke('remote:preview-input', value),
  setViewOnly: (id, enabled) => ipcRenderer.invoke('remote:view-only', { id, enabled }),
  openHostInk: (value) => ipcRenderer.invoke('remote:view-ink-open', value),
  applyHostInk: (value) => ipcRenderer.invoke('remote:view-ink-apply', value),
  closeHostInk: (value) => ipcRenderer.invoke('remote:view-ink-close', value),
  clipboardRead: (id) => ipcRenderer.invoke('remote:clipboard-read', { id }),
  clipboardWrite: (id, text) => ipcRenderer.invoke('remote:clipboard-write', { id, text }),
  clipboardImageRead: (id) => ipcRenderer.invoke('remote:clipboard-image-read', { id }),
  clipboardImageWrite: (id, png) => ipcRenderer.invoke('remote:clipboard-image-write', { id, png }),
  clipboardImageCancel: (id, purpose) => ipcRenderer.invoke('remote:clipboard-image-cancel', { id, purpose }),
  chooseFile: (session) => ipcRenderer.invoke('file:send', { session }),
  dropSendFile: (session, filename) => ipcRenderer.invoke('file:drop-send', { session, filename }),
  toggleHostDropWindow: (open) => ipcRenderer.invoke('remote:host-drop-window', open),
  pickFiles: (session) => ipcRenderer.invoke('file:pick-send', { session }),
  pickNextFile: (session) => ipcRenderer.invoke('file:pick-next', { session }),
  cancelFilePick: (session) => ipcRenderer.invoke('file:pick-cancel', { session }),
  onFileDrop: (callback) => { onFileDrop = callback; },
  receiveFile: (session, file) => ipcRenderer.invoke('file:receive', { session, file }),
  receivePreview: (session, file) => ipcRenderer.invoke('file:receive-preview', { session, file }),
  finishPreview: (session, id) => ipcRenderer.invoke('file:finish-preview', { session, id }),
  closePreview: (session, id) => ipcRenderer.invoke('file:close-preview', { session, id }),
  chooseFolder: (session) => ipcRenderer.invoke('file:pick-folder', { session }),
  receiveFolder: (session, manifest, resume) => ipcRenderer.invoke('file:receive-folder', { session, manifest, resume }),
  skipFolderPrefix: (session, id, completed) => ipcRenderer.invoke('file:skip-folder-prefix', { session, id, completed }),
  openFolderFile: (session, id, index) => ipcRenderer.invoke('file:open-folder-member', { session, id, index }),
  receiveFolderFile: (session, id, index, file) => ipcRenderer.invoke('file:receive-folder-member', { session, id, index, file }),
  finishFolder: (session, direction, id) => ipcRenderer.invoke('file:finish-folder', { session, direction, id }),
  closeFolder: (session, direction, id) => ipcRenderer.invoke('file:close-folder', { session, direction, id }),
  readFileChunk: (session, id, offset) => ipcRenderer.invoke('file:read', { session, id, offset }),
  writeFileChunk: (session, id, offset, bytes) => ipcRenderer.invoke('file:write', { session, id, offset, bytes }),
  finishFile: (session, id) => ipcRenderer.invoke('file:finish', { session, id }),
  closeFile: (session, direction, id) => ipcRenderer.invoke('file:close', { session, direction, id }),
  onEvent: (callback) => ipcRenderer.on('remote:event', (_event, value) => callback(value))
}));
