'use strict';

const api = window.remote;
const $ = (id) => document.getElementById(id);
const video = $('preview');
const secondaryVideo = $('secondary-preview');
const sessionSection = $('session');
const connection = $('connection');
const errorPanel = $('error');
const calls = new Map();
let profile;
let devices = [];
let groupFilter = 'all';
let groupEditorPeer;
let pendingPeer;
let current;
let currentFileCall;
let reconnectingCall;
function isActiveCall(call) { return Boolean(call && (current === call || currentFileCall === call)); }
let keyboardEditor;
let pendingDeviceShortcut;
let deviceShortcutTimeout;
let remoteAppDialog;
const maxPreviewSlots = 4;
const previewWindows = new Map();
function closeAllPreviewWindows() {
  for (const child of [...previewWindows.values()]) child.close();
  previewWindows.clear();
}
function advertisedPreviewMids(call) {
  return (call.previewSlots || [])
    .filter((slot) => slot.transceiver?.currentDirection === 'sendonly' && slot.transceiver.mid !== null)
    .map((slot) => slot.transceiver.mid);
}
let localShortcutDraft;
let shortcutRecording;
let powerDialog;
let clientLockState;
let clientLockRevision = 0;
let remoteFolderConfig;
let remoteFolderConfigRevision = 0;
let remoteFolderConfigBusy = false;
let remoteFolderBrowser;
let signalingProxyEditor;
let tcpMappingUi;
let virtualDisplayUi;
let diskMountUi;
const powerActions = new Map([['lock', '锁屏'], ['cad', 'Ctrl+Alt+Del'], ['restart', '重启'], ['shutdown', '关机']]);

function notice(message) { errorPanel.textContent = message || ''; }
function errorMessage(error) { return error?.message?.replace(/^Error invoking remote method '[^']+': Error: /, '') || '操作失败。'; }

function run(action) {
  return async (event) => {
    try {
      await action(event);
    } catch (error) {
      notice(errorMessage(error));
    }
  };
}

function showConnection(online, text) {
  connection.classList.toggle('online', online);
  connection.textContent = text;
}

function clientLocked() { return clientLockState?.locked === true; }

function refreshClientLockControls() {
  const configured = clientLockState?.configured === true;
  const locked = clientLocked();
  $('client-lock-controls').hidden = !clientLockState || locked;
  $('client-lock-settings').textContent = configured ? '安全锁设置' : '设置安全锁';
  $('client-lock-now').hidden = $('client-lock-remove').hidden = !configured;
  $('client-lock-panel').hidden = !locked;
  for (const id of ['restore-host', 'minimize-tray', 'prevent-sleep', 'lock-on-disconnect', 'keep-session-on-lock', 'launch-login',
    'manage-device-groups', 'local-shortcuts', 'session-shortcuts', 'session-key-map', 'network-proxy', 'relay-fallback', 'check-update']) {
    if ($(id)) $(id).disabled = locked;
  }
}

function setClientLockState(state) {
  const wasLocked = clientLocked();
  clientLockState = state;
  const locked = clientLocked();
  refreshClientLockControls();
  if (locked && !wasLocked) {
    pendingPeer = undefined;
    $('pair-form').hidden = true;
    $('peer-pin').value = '';
    $('token').value = '';
    $('pair-code').hidden = true;
    $('pin-value').value = '';
    if (keyboardEditor) closeKeyboardEditor();
    if (localShortcutDraft) closeLocalShortcutEditor();
    if (remoteAppDialog?.local) closeRemoteAppDialog();
    if ($('device-group-dialog').open) $('device-group-dialog').close();
    signalingProxyEditor?.close();
    tcpMappingUi?.closeAll();
    virtualDisplayUi?.closeAll();
    diskMountUi?.closeAll();
  }
  if (profile) {
    $('enrollment').hidden = !!profile.name || locked;
    updateHost();
    if (wasLocked !== locked) renderDevices();
  }
}

function updateHost() {
  const locked = clientLocked();
  $('toggle-host').textContent = profile.hosting ? (locked ? '本次停止被控' : '关闭被控') : '开启被控';
  $('toggle-host').disabled = locked && !profile.hosting;
  $('generate-pin').hidden = locked || !profile.hosting || profile.hostingPaused;
  $('host-remote-apps').disabled = locked || Boolean(current);
  $('host-tcp-mappings').disabled = locked || Boolean(current);
  $('host-virtual-displays').disabled = locked;
  $('allow-display-modes').disabled = locked || Boolean(current && !profile.displayModesEnabled);
  $('allow-host-output-mute').disabled = locked || Boolean(current && !profile.hostOutputMuteAllowed);
  $('allow-virtual-display').disabled = locked || Boolean(current && !profile.virtualDisplayAllowed);
  $('headless-virtual-display').disabled = locked;
  $('allow-virtual-gamepad').disabled = locked || Boolean(current && !profile.virtualGamepadAllowed);
  $('allow-disk-mount').disabled = locked || Boolean(current && !profile.diskMountAllowed);
  $('allow-wol-relay').disabled = locked;
  $('privacy-settings-btn').disabled = locked;
  $('display').disabled = locked || profile.hosting;
  $('hosting-state').textContent = profile.hosting
    ? (profile.hostingPaused ? 'Windows 已锁定，被控已暂停' : '已开启，允许已授权设备连接')
    : (locked && profile.restoreHosting ? '本次运行已停止被控' : '已关闭');
  refreshRemoteFolderConfig();
}

function refreshRemoteFolderConfig() {
  const ready = Boolean(remoteFolderConfig);
  const configured = remoteFolderConfig?.configured === true;
  const disabled = !ready || clientLocked() || remoteFolderConfigBusy;
  $('share-remote-folder').textContent = configured ? '更换共享目录' : '选择共享目录';
  $('share-remote-folder').disabled = disabled;
  $('clear-remote-folder').hidden = !configured;
  $('clear-remote-folder').disabled = disabled;
  $('remote-folder-share-status').textContent = configured ? '已共享：' + remoteFolderConfig.label : '尚未共享目录';
}

function setRemoteFolderConfig(config, changed = false) {
  if (!config || typeof config.configured !== 'boolean') return;
  remoteFolderConfigRevision++;
  remoteFolderConfig = config;
  refreshRemoteFolderConfig();
  if (current?.role === 'host') current.files?.refreshBrowse(changed);
}

async function loadRemoteFolderConfig() {
  if (typeof api.remoteFolderConfig !== 'function') return;
  const revision = remoteFolderConfigRevision;
  const config = await api.remoteFolderConfig().catch(() => null);
  if (revision === remoteFolderConfigRevision) setRemoteFolderConfig(config);
}

function remoteAppRoute(call) {
  return current === call && !call.fileOnly && canControl(call) && routeAllowed(call) &&
    call.verifiedRouteGeneration === call.restartCount && call.rtc.connectionState === 'connected' &&
    isMotionControl(call.channel) && call.channel.readyState === 'open' && !call.restartInProgress &&
    !call.inputRestartPending && !call.inputFailed;
}

function canLaunchRemoteApp(call) {
  return remoteAppRoute(call) && !call.displaySwitch && !call.screenModePending;
}

function closeRemoteAppDialog() {
  remoteAppDialog = undefined;
  $('remote-app-dialog').close();
}

function showRemoteAppRows(apps, local) {
  const state = remoteAppDialog;
  if (!state) return;
  const rows = apps.map(({ id, label }) => {
    const row = document.createElement('div');
    row.className = 'remote-app-row';
    const name = document.createElement('span');
    name.textContent = label;
    const action = document.createElement('button');
    action.textContent = local ? '移除' : '启动';
    action.setAttribute('aria-label', `${action.textContent} ${label}`);
    action.type = 'button';
    action.disabled = local ? Boolean(current || state.editing) : state.call.remoteApps.busy();
    action.addEventListener('click', run(async () => {
      if (remoteAppDialog !== state) return;
      if (local) {
        if (current || state.editing) return;
        state.editing = true;
        try { await api.hostAppsRemove(id); }
        finally { state.editing = false; await refreshHostAppDialog(state); }
      } else if (state.call.remoteApps.launch(id)) closeRemoteAppDialog();
    }));
    row.append(name, action);
    return row;
  });
  if (!rows.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = local ? '尚未允许任何应用。' : '被控端当前没有可启动的应用。';
    rows.push(empty);
  }
  $('remote-app-list').replaceChildren(...rows);
  $('remote-app-add').disabled = Boolean(current || state.editing || !local);
}

async function refreshHostAppDialog(state) {
  if (remoteAppDialog !== state || !state.local) return;
  const rows = await api.hostAppsList();
  if (remoteAppDialog === state) showRemoteAppRows(rows, true);
}

function refreshRemoteAppButton(call) {
  if (current !== call) return;
  const apps = call.role === 'controller' ? call.remoteApps?.list() || [] : [];
  $('session-remote-apps').hidden = apps.length === 0;
  $('session-remote-apps').disabled = Boolean(call.remoteApps?.busy());
  if (remoteAppDialog?.call !== call) return;
  if (!apps.length) closeRemoteAppDialog();
  else if (remoteAppDialog.rows !== apps) {
    remoteAppDialog.rows = apps;
    showRemoteAppRows(apps, false);
  }
}

async function fetchProfile() {
  const lockRevision = clientLockRevision;
  profile = await api.profile();
  devices = profile.devices;
  if (clientLockRevision === lockRevision) setClientLockState(profile.clientLock);
  showLocalShortcutLabels();
  $('enrollment').hidden = !!profile.name || clientLocked();
  $('workspace').hidden = !profile.name;
  $('server').value = profile.origin;
  $('local-id').textContent = '本机设备 ID ' + profile.id;
  $('restore-host').checked = profile.restoreHosting;
  $('relay-fallback').checked = profile.relayFallbackEnabled === true;
  $('allow-display-modes').checked = profile.displayModesEnabled === true;
  $('allow-host-output-mute').checked = profile.hostOutputMuteAllowed === true;
  $('allow-virtual-display').checked = profile.virtualDisplayAllowed === true;
  $('headless-virtual-display').checked = profile.headlessVirtualDisplay === true;
  $('allow-virtual-gamepad').checked = profile.virtualGamepadAllowed === true;
  $('allow-disk-mount').checked = profile.diskMountAllowed === true;
  $('allow-wol-relay').checked = profile.wolRelayAllowed === true;
  $('minimize-tray').checked = profile.minimizeToTray !== false;
  $('prevent-sleep').checked = profile.preventSleep !== false;
  $('lock-on-disconnect').checked = profile.lockOnDisconnect === true;
  if ($('keep-session-on-lock')) $('keep-session-on-lock').checked = profile.keepSessionOnLock === true;
  if ($('session-lock-on-disconnect')) $('session-lock-on-disconnect').checked = profile.lockOnDisconnect === true;
  $('launch-login').checked = profile.launchAtLogin === true;

  const selected = profile.selectedDisplay || $('display').value;
  $('display').replaceChildren(...profile.displays.map((display) => {
    const option = document.createElement('option');
    option.value = display.id;
    option.textContent = display.label + ' · ' + display.width + '×' + display.height;
    return option;
  }));
  if (profile.displays.some((item) => item.id === selected)) $('display').value = selected;
  updateHost();
  if (profile.ready) showConnection(true, '在线');
  if (current?.role === 'host' && current.channel?.readyState === 'open') {
    const call = current;
    if (!call.previewChanging) {
      for (const slot of call.previewSlots || []) {
        if (slot.displayId && !profile.displays.some((display) => display.id === slot.displayId)) {
          await stopHostPreview(call, slot);
          sendPreviewState(call, slot, 0, true);
        }
      }
    }
    sendHostDisplays(call);
  }
}

function sendHostDisplays(call) {
  if (!call || call.role !== 'host' || !profile) return;
  const currentId = call.displayId || profile.selectedDisplay || profile.displays?.[0]?.id || '';
  const list = (profile.displays || []).map((d) => ({
    id: d.id, label: d.label, width: d.width, height: d.height,
    scaleFactor: Number.isFinite(d.scaleFactor) && d.scaleFactor >= 0.5 && d.scaleFactor <= 4 ? d.scaleFactor : 1
  }));
  const mids = advertisedPreviewMids(call);
  return sendData(call, { type: 'displays', current: currentId, displays: list, switchResult: true, powerRequestVersion: 1, nativeAvc: true,
    previewMid: mids[0], ...(mids.length ? { previewMids: mids } : {}) });
}

async function sendHostScreenModes(call) {
  if (call.role !== 'host' || !remoteAppRoute(call) || call.switchingDisplay) return;
  const display = call.displayId;
  const generation = call.restartCount;
  const catalog = profile.displayModesEnabled
    ? readScreenModeCatalog(await api.sessionScreenModes(call.id).catch(() => null)) : null;
  if (current === call && call.displayId === display && call.restartCount === generation &&
      remoteAppRoute(call) && !call.switchingDisplay) {
    sendData(call, { type: 'screen-mode-list', ...(catalog?.display === display ? catalog : noScreenModes) });
  }
}

function watchHostVideoTrack(call, track) {
  track.addEventListener('ended', () => {
    if (current === call && call.videoSender?.track === track && !call.hostSecureDesktop &&
        !call.changingScreenMode && !call.changingVirtualTopology) {
      void api.close(call.id).catch(() => {});
    }
  });
}

function syncHostCursor(call) {
  if (!call.hostCursor) return;
  if (call.hostSecureDesktop || call.lockedMedia) {
    call.hostCursor.stop();
    return;
  }
  const enabled = current === call && call.cursorNegotiated && call.nativeCapture?.track === call.videoSender?.track &&
    call.videoSender?.track?.readyState === 'live' && !call.nativeCapture.failed && !call.switchingDisplay &&
    !call.promotingNativeCapture && !call.changingVirtualTopology && !call.inputRestartPending && routeAllowed(call) &&
    call.channel?.readyState === 'open' && call.hostCursorChannel?.readyState === 'open';
  if (enabled) call.hostCursor.start(call.displayId);
  else call.hostCursor.stop();
  if (!call.privacyChanging && call.startupNativeTrack && call.descriptionApplied && call.cursorNegotiated && routeAllowed(call) &&
      call.channel?.readyState === 'open' && call.hostCursorChannel?.readyState === 'open' &&
      !call.qualityApplying && !call.switchingDisplay &&
      !call.changingVirtualTopology && !call.inputRestartPending && !call.restartInProgress) {
    const fallback = call.startupNativeTrack;
    call.startupNativeTrack = undefined;
    void selectNativeHostTrack(call, fallback, undefined, true).catch(() => {});
  }
}

function closeHostNativeCapture(call) {
  call.hostCursor?.stop();
  const capture = call.nativeCapture;
  call.nativeCapture = undefined;
  return capture && api.stopNativeCapture(call.id, capture.token).catch(() => {});
}

async function restoreHostVideo(call) {
  const capture = call.nativeCapture;
  if (current !== call || !capture || capture.track !== call.videoSender?.track ||
      call.hostSecureDesktop || call.switchingDisplay || call.promotingNativeCapture) return false;
  if (call.changingVirtualTopology) return false;
  call.switchingDisplay = true;
  call.hostCursor?.stop();
  let replacement;
  try {
    const stream = await acquireCapture(call, false, call.displayId);
    [replacement] = stream.getVideoTracks();
    for (const track of stream.getTracks()) if (track !== replacement) track.stop();
    if (current !== call || call.nativeCapture !== capture) return false;
    if (replacement?.readyState !== 'live') throw Error('无法恢复屏幕画面。');
    replacement.contentHint = 'motion';
    await call.videoSender.replaceTrack(replacement);
    if (current !== call) return false;
    call.local.removeTrack(capture.track);
    call.local.addTrack(replacement);
    closeHostNativeCapture(call);
    watchHostVideoTrack(call, replacement);
    replacement = undefined;
    await setHostEncoding(call, call.lastQuality || autoQuality).catch(() => {});
    return true;
  } catch {
    if (current === call) await api.close(call.id).catch(() => {});
    return false;
  } finally {
    replacement?.stop();
    call.switchingDisplay = false;
  }
}

function setupHostCursor(call) {
  const channel = call.rtc.createDataChannel('cursor-v1', { ordered: false, maxRetransmits: 0 });
  call.hostCursorChannel = channel;
  call.hostCursor = createHostCursorTracker({
    push: true,
    read: () => api.readNativeCursor(call.nativeCapture?.token),
    readBitmap: (id) => api.readNativeCursorBitmap?.(call.nativeCapture?.token, id) ?? null,
    sendState: (packet) => {
      if (current !== call || !routeAllowed(call) || call.channel?.readyState !== 'open') return false;
      if (packet.enabled) return sendHostDisplays(call) && sendData(call, packet);
      try {
        call.channel.send(JSON.stringify(packet));
        return true;
      } catch { return false; }
    },
    sendBitmap: (packet) => current === call && routeAllowed(call) && call.channel?.readyState === 'open' &&
      call.channel.bufferedAmount < 65536 && sendData(call, packet),
    sendPosition: (packet) => {
      if (channel.readyState !== 'open' || channel.bufferedAmount > 1024) return false;
      try {
        channel.send(JSON.stringify(packet));
        return true;
      } catch { return false; }
    },
    allowed: (display) => current === call && call.displayId === display && routeAllowed(call),
    failed: () => void restoreHostVideo(call)
  });
  channel.onopen = () => syncHostCursor(call);
  channel.onclose = () => {
    if (call.nativeCapture) call.nativeCapture.failed = true;
    if (call.cursorNegotiated) void restoreHostVideo(call);
  };
}

async function openHostNativeCapture(call, display, cold = false) {
  if (typeof api.startNativeCapture !== 'function') return;
  const native = await api.startNativeCapture(call.id, display, cold).catch(() => null);
  if (!native) return;
  const { token, size, displayColor } = native;
  const track = $('native-capture-track').srcObject?.getVideoTracks()[0];
  if (current !== call || track?.readyState !== 'live') {
    void api.stopNativeCapture(call.id, token).catch(() => {});
    return;
  }
  try { if (!call.hostCursorChannel) setupHostCursor(call); } catch {
    void api.stopNativeCapture(call.id, token).catch(() => {});
    return;
  }
  const capture = { token, track, size, displayColor };
  call.nativeCapture = capture;
  if (!api.watchNativeCursor(token, () => {
    if (current === call && call.nativeCapture?.token === token) call.hostCursor?.refresh();
  })) {
    await closeHostNativeCapture(call);
    return;
  }
  return capture;
}

async function selectNativeHostTrack(call, fallback, mode, startup = false) {
  if (current !== call || call.hostSecureDesktop || !call.cursorNegotiated || call.hostCursorChannel?.readyState !== 'open' ||
      !routeAllowed(call) || call.videoSender?.track !== fallback) return;
  const generation = call.restartCount;
  const desktopRevision = call.desktopRevision;
  const display = call.displayId;
  const capture = await openHostNativeCapture(call, display);
  if (!capture) return;
  const currentDesktop = () => current === call && !call.hostSecureDesktop && desktopRevision === call.desktopRevision;
  const usable = () => currentDesktop() && generation === call.restartCount && routeAllowed(call) &&
    call.displayId === display && call.nativeCapture === capture && !capture.failed && capture.track.readyState === 'live' &&
    call.hostCursorChannel?.readyState === 'open';
  let installed = false;
  let promoting = false;
  try {
    if (!usable() || call.videoSender?.track !== fallback || (mode && !sameScreenMode(capture.size, mode))) return;
    if (startup) {
      if (call.switchingDisplay || call.previewChanging ||
          call.changingVirtualTopology || call.qualityApplying || call.inputRestartPending || call.restartInProgress) return;
      call.promotingNativeCapture = promoting = true;
    }
    capture.track.contentHint = 'motion';
    try { await call.videoSender.replaceTrack(capture.track); } catch { return; }
    if (!usable()) {
      if (currentDesktop()) await call.videoSender.replaceTrack(fallback);
      return;
    }
    call.local?.removeTrack(fallback);
    call.local?.addTrack(capture.track);
    fallback.stop();
    installed = true;
    if (startup) await setHostEncoding(call, call.lastQuality || autoQuality).catch(() => {});
  } finally {
    if (!installed && call.nativeCapture === capture) await closeHostNativeCapture(call);
    if (promoting) {
      call.promotingNativeCapture = false;
      if (capture.failed && installed) void restoreHostVideo(call);
      else syncHostCursor(call);
    }
  }
}

async function applyHostScreenMode(call, event) {
  const mode = readScreenMode(event);
  if (!remoteAppRoute(call) || event.display !== call.displayId || !mode ||
      typeof event.request !== 'string' || !screenModeRequestId.test(event.request)) return;
  const now = performance.now();
  call.screenModeRequests ??= new Set();
  if (call.screenModeRequests.has(event.request) || call.screenModeRequests.size >= 1024 ||
      now - (call.screenModeRequestedAt ?? -Infinity) < 600) return;
  call.screenModeRequests.add(event.request);
  call.screenModeRequestedAt = now;
  const result = (ok) => sendData(call, { type: 'screen-mode-result', display: event.display, request: event.request, ok });
  if (!profile.displayModesEnabled || call.switchingDisplay || call.promotingNativeCapture || call.qualityApplying ||
      call.previewChanging || call.privacyChanging || !call.videoSender?.track) {
    result(false);
    return;
  }
  const generation = call.restartCount;
  call.changingScreenMode = true;
  call.switchingDisplay = true;
  call.hostCursor?.stop();
  let replacement;
  let installed = false;
  let changed = false;
  try {
    suspendHostMotion(call, true);
    await api.input(call.id, { type: 'release' });
    const catalog = readScreenModeCatalog(await api.setSessionScreenMode({ id: call.id, display: event.display, ...mode }));
    if (current !== call) return;
    if (!catalog || catalog.display !== event.display || !sameScreenMode(catalog.current, mode)) {
      result(false);
      return;
    }
    changed = true;
    if (!remoteAppRoute(call) || call.restartCount !== generation) throw Error('分辨率调整期间连接中断。');
    const stream = await acquireCapture(call, false, event.display);
    replacement = stream.getVideoTracks()[0];
    for (const track of stream.getTracks()) if (track !== replacement) track.stop();
    if (current !== call) return;
    const settings = replacement?.getSettings();
    if (replacement?.readyState !== 'live' || !captureMatchesScreenMode(settings?.width, settings?.height, mode) ||
        !remoteAppRoute(call) || call.restartCount !== generation) throw Error('无法采集调整后的主屏。');
    const previous = call.videoSender.track;
    replacement.contentHint = 'motion';
    await call.videoSender.replaceTrack(replacement);
    if (current !== call) return;
    call.local?.removeTrack(previous);
    call.local?.addTrack(replacement);
    await closeHostNativeCapture(call);
    previous.stop();
    installed = true;
    watchHostVideoTrack(call, replacement);
    await selectNativeHostTrack(call, replacement, mode);
    if (current !== call) return;
    if (!await setHostEncoding(call, call.lastQuality || autoQuality) ||
        current !== call || call.restartCount !== generation || !remoteAppRoute(call)) throw Error('无法确认调整后的画面。');
    if (!sendData(call, { type: 'screen-mode-list', ...catalog }) || !result(true)) {
      throw Error('无法确认调整后的分辨率。');
    }
  } catch {
    if (current !== call) return;
    if (changed) {
      call.closeMessage = '无法确认调整后的主屏，已结束共享。';
      await api.close(call.id).catch(() => {});
    } else result(false);
  } finally {
    if (!installed) replacement?.stop();
    call.switchingDisplay = false;
    if (call.nativeCapture?.failed) void restoreHostVideo(call);
    else syncHostCursor(call);
    call.changingScreenMode = false;
    if (current === call && !changed) void sendHostScreenModes(call);
  }
}

function sendPreviewState(call, slot, request, ok) {
  if (!slot || slot.transceiver?.currentDirection !== 'sendonly') return;
  const token = slot.input?.ready ? slot.input.token : undefined;
  return sendData(call, { type: 'preview-state', mid: slot.transceiver.mid, slot: slot.index,
    display: slot.displayId || '', request, ok, ...(token ? { inputToken: token } : {}) });
}

function previewSlotSharesPrimaryTransport(call, slot) {
  const primary = call.role === 'host' ? call.videoSender : call.mainVideoTransceiver?.receiver;
  const preview = call.role === 'host' ? slot?.transceiver?.sender : slot?.transceiver?.receiver;
  return Boolean(primary?.transport && preview?.transport === primary.transport && call.rtc.sctp?.transport === primary.transport);
}

function revokeHostPreviewInput(call, announce = true, targetSlot = null) {
  const slots = targetSlot ? [targetSlot] : (call.previewSlots || []);
  for (const slot of slots) {
    const binding = slot.input;
    if (!binding) continue;
    slot.input = undefined;
    void api.setPreviewInput({ id: call.id, display: '', token: binding.token, generation: binding.generation }).catch(() => {});
    if (announce) sendPreviewState(call, slot, 0, true);
  }
}

function hostPreviewSlotInputReady(call, slot) {
  return Boolean(slot && inputRouteReady(call) && call.verifiedRouteGeneration === call.restartCount && !call.previewChanging &&
    !call.restartInProgress && !call.privacyChanging && !call.privacyActive && slot.displayId &&
    slot.transceiver?.sender.track?.readyState === 'live' && previewSlotSharesPrimaryTransport(call, slot));
}

async function refreshHostPreviewInput(call) {
  if (!call.previewInteractive) return;
  for (const slot of call.previewSlots || []) {
    if (!hostPreviewSlotInputReady(call, slot)) {
      revokeHostPreviewInput(call, true, slot);
      continue;
    }
    if (slot.input) {
      if (slot.input.ready && !slot.input.sent) slot.input.sent = sendPreviewState(call, slot, 0, true);
      continue;
    }
    const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const binding = { display: slot.displayId, generation: call.restartCount, token, ready: false, sent: false };
    slot.input = binding;
    const accepted = await api.setPreviewInput({ id: call.id, display: binding.display, generation: binding.generation, token }).catch(() => false);
    if (slot.input !== binding) continue;
    if (!accepted || !hostPreviewSlotInputReady(call, slot) || slot.displayId !== binding.display || call.restartCount !== binding.generation) {
      revokeHostPreviewInput(call, true, slot);
      continue;
    }
    binding.ready = true;
    binding.sent = sendPreviewState(call, slot, 0, true);
  }
}

function receiveHostPreviewInput(call, packet, length) {
  const { event, display, token } = packet;
  const slot = (call.previewSlots || []).find((entry) => entry.input?.sent && entry.input.display === display && entry.input.token === token);
  const binding = slot?.input;
  if (length > 512 || packet.v !== 1 || !binding ||
      !hostPreviewSlotInputReady(call, slot) || !['move', 'button', 'wheel', 'key', 'release'].includes(event?.type) ||
      !acceptInputRate(call)) return;
  return queueTrackpadInput(call, () => {
    if (slot.input !== binding || !hostPreviewSlotInputReady(call, slot)) return;
    call.motionInput?.suspend(true);
    return api.previewInput({ id: call.id, display, token, event });
  });
}

function stopHostPreview(call, targetSlot = null) {
  const slots = targetSlot ? [targetSlot] : (call.previewSlots || []);
  const pending = [];
  for (const slot of slots) {
    revokeHostPreviewInput(call, false, slot);
    const sender = slot.transceiver?.sender;
    const track = sender?.track;
    const display = slot.displayId;
    slot.displayId = '';
    track?.stop();
    if (display) void api.abandonCapture(call.id, display, 'preview').catch(() => {});
    if (track && sender) pending.push(sender.replaceTrack(null).catch(() => {}));
  }
  call.previewId = call.previewSlots?.[0]?.displayId || '';
  return Promise.all(pending);
}

async function setHostPreview(call, target, request, slotIndex = 0) {
  const slot = (call.previewSlots || [])[slotIndex];
  const transceiver = slot?.transceiver;
  if (current !== call || call.role !== 'host' || !call.permissions.includes('view') ||
      transceiver?.currentDirection !== 'sendonly') return;
  const duplicateTarget = target && (call.previewSlots || []).some((other) => other !== slot && other.displayId === target);
  if (call.previewChanging || call.switchingDisplay || (target && (!previewSlotSharesPrimaryTransport(call, slot) ||
      target === call.displayId || duplicateTarget || call.privacyActive || call.privacyChanging))) {
    sendPreviewState(call, slot, request, false);
    return;
  }
  const now = performance.now();
  if (target && target !== slot.displayId && now - (call.previewCaptureAt ?? -Infinity) < 400) {
    sendPreviewState(call, slot, request, false);
    return;
  }
  call.previewChanging = true;
  revokeHostPreviewInput(call, true, slot);
  const sender = transceiver.sender;
  const generation = call.restartCount;
  let previous;
  let replacement;
  let installed = false;
  let captureConfirmed = false;
  let captureStarted = false;
  try {
    if (!target) {
      await stopHostPreview(call, slot);
    } else if (target !== slot.displayId) {
      captureStarted = true;
      call.previewCaptureAt = now;
      const stream = await acquireCapture(call, false, target, 'preview');
      replacement = stream.getVideoTracks()[0];
      for (const track of stream.getTracks()) if (track !== replacement) track.stop();
      if (current !== call || call.channel?.readyState !== 'open') return;
      if (replacement?.readyState !== 'live' || !profile.displays.some((display) => display.id === target)) {
        throw Error('副屏画面不可用。');
      }
      replacement.contentHint = 'detail';
      const parameters = sender.getParameters();
      const encoding = parameters.encodings[0];
      if (encoding) {
        const activeCount = (call.previewSlots || []).filter((entry) => entry.displayId && entry !== slot).length + 1;
        encoding.maxFramerate = activeCount > 2 ? 20 : 24;
        encoding.maxBitrate = activeCount > 2 ? 1_200_000 : 1_800_000;
        encoding.priority = 'low';
        encoding.networkPriority = 'low';
        await sender.setParameters(parameters);
      }
      if (current !== call || call.channel?.readyState !== 'open') return;
      previous = sender.track;
      await sender.replaceTrack(replacement);
      if (current !== call || call.channel?.readyState !== 'open') return;
      if (call.restartCount === generation && replacement.readyState === 'live') {
        captureConfirmed = await api.confirmPreviewCapture({ id: call.id, display: target, generation });
      }
      if (!captureConfirmed) throw Error('副屏采集未获确认。');
      if (current !== call || call.channel?.readyState !== 'open' || call.restartCount !== generation ||
          replacement.readyState !== 'live') return;
      installed = true;
      slot.displayId = target;
      call.previewId = call.previewSlots?.[0]?.displayId || '';
      previous?.stop();
      replacement.addEventListener('ended', () => {
        if (current === call && sender.track === replacement) {
          if (call.previewChanging || call.switchingDisplay) return;
          void setHostPreview(call, '', 0, slot.index);
        }
      });
    }
    if (current === call) sendPreviewState(call, slot, request, true);
  } catch {
    if (current === call) sendPreviewState(call, slot, request, false);
  } finally {
    if (!installed) {
      if (captureConfirmed) {
        if (current === call) await stopHostPreview(call, slot);
        previous?.stop();
      } else if (replacement && sender.track === replacement) {
        await sender.replaceTrack(current === call && previous?.readyState === 'live' ? previous : null).catch(() => {});
      }
      replacement?.stop();
      if (captureStarted) void api.abandonCapture(call.id, target, 'preview').catch(() => {});
    }
    call.previewChanging = false;
    if (current === call && slot.displayId && (transceiver.sender.track?.readyState !== 'live' ||
        !profile.displays.some((display) => display.id === slot.displayId))) {
      await stopHostPreview(call, slot);
      sendPreviewState(call, slot, 0, true);
    }
    if (current === call) void refreshHostPreviewInput(call);
  }
}

const privacyErrors = {
  permission: '请使用已配对且有操控权限的设备。',
  busy: '显示器正在切换，请稍后重试。',
  shortcut: '被控电脑的防窥恢复快捷键已被占用。',
  curtain: '被控电脑未能开启普通黑屏。'
};

function sendPrivacyState(call, failed, error) {
  sendData(call, { type: 'privacy-state', enabled: Boolean(call.privacyActive), failed, error });
}

function showPrivacyState(call, { enabled, failed, error }) {
  call.privacyActive = enabled === true;
  if (call.role === 'controller' && call.privacyActive) {
    stopViewerAnnotation(call, true);
    clearPreviewControllerBinding(call);
    closeAllPreviewWindows();
  }
  $('toggle-privacy').textContent = call.privacyActive ? '关闭防窥屏' : '开启防窥屏';
  if (failed) notice(Object.hasOwn(privacyErrors, error) ? privacyErrors[error] : '被控电脑未能切换防窥屏。');
  if (call.role === 'controller') {
    clearTimeout(call.privacyRequest);
    call.privacyRequest = undefined;
    refreshPreview(call);
  }
  else sendPrivacyState(call, failed, error);
}

async function setHostPrivacy(call, enabled, remotely = false) {
  if (current !== call || call.privacyChanging || (remotely && !canControl(call))) return;
  call.privacyChanging = true;
  try {
    if (enabled) {
      if ((call.previewSlots || []).some((slot) => slot.displayId)) {
        await stopHostPreview(call);
        for (const slot of call.previewSlots) sendPreviewState(call, slot, 0, true);
      }
      stopHostAnnotation(call, true);
    }
    if (current !== call) return;
    const state = await api.privacy(call.id, enabled, remotely);
    if (current === call && state) showPrivacyState(call, state);
  } finally {
    call.privacyChanging = false;
    const queuedQuality = call.privacyQuality;
    call.privacyQuality = undefined;
    if (queuedQuality && current === call) void applyHostQuality(call, queuedQuality);
    if (current === call) syncHostCursor(call);
  }
}

async function switchHostDisplay(call, targetId) {
  const result = (ok) => {
    sendData(call, { type: 'display-switch-result', display: targetId, ok });
    return ok;
  };
  if (current !== call || call.role !== 'host' || !call.permissions.includes('view')) return;
  if (call.hostSecureDesktop || call.lockedMedia || call.switchingDisplay || call.promotingNativeCapture ||
      call.previewChanging || call.privacyChanging || !targetId) {
    return result(false);
  }
  if (targetId === call.displayId) {
    sendHostDisplays(call);
    return result(true);
  }
  call.switchingDisplay = true;
  call.hostCursor?.stop();
  revokeHostPreviewInput(call);
  stopHostAnnotation(call, true);
  const previous = call.videoSender?.track;
  const desktopRevision = call.desktopRevision;
  const currentDesktop = () => current === call && !call.hostSecureDesktop && desktopRevision === call.desktopRevision;
  let replacement;
  let committed = false;
  try {
    if (!previous || call.qualityApplying) throw Error('请稍后重试。');
    if (call.permissions.includes('input')) await api.input(call.id, { type: 'release' });
    if (!currentDesktop()) return;
    const stream = await acquireCapture(call, false, targetId);
    replacement = stream.getVideoTracks()[0];
    for (const track of stream.getTracks()) if (track !== replacement) track.stop();
    if (!currentDesktop()) {
      return;
    }
    if (!replacement || replacement.readyState !== 'live') throw Error('新显示器未提供画面。');
    // While native video is presenting, this track is the fallback. The
    // approved live track can be bound without waiting for a second decoder.
    if (!call.hdrMediaPresented || !call.hdrMediaRequest) await waitForCaptureFrame(call, replacement);
    if (!currentDesktop()) return;
    replacement.contentHint = 'motion';
    await call.videoSender.replaceTrack(replacement);
    if (!currentDesktop()) return;
    const conflictingPreview = (call.previewSlots || []).find((slot) => slot.displayId === targetId);
    if (conflictingPreview) {
      await stopHostPreview(call, conflictingPreview);
      sendPreviewState(call, conflictingPreview, 0, true);
    }
    const info = await api.switchDisplay(call.id, targetId);
    if (!currentDesktop()) return;
    committed = true;
    call.local?.addTrack(replacement);
    call.local?.removeTrack(previous);
    call.displayId = info.current;
    if (!call.nativeAvcSending || !info.hdrRequest) call.hdrMediaPresented = false;
    call.hdrSourcePaused = false;
    const closingCapture = closeHostNativeCapture(call);
    previous.stop();
    watchHostVideoTrack(call, replacement);
    const mids = advertisedPreviewMids(call);
    sendData(call, { type: 'displays', current: info.current, displays: info.displays, switchResult: true,
      hdrRequest: info.hdrRequest, previewMid: mids[0], ...(mids.length ? { previewMids: mids } : {}) });
    await closingCapture;
    call.startupNativeTrack = call.cursorNegotiated ? replacement : undefined;
    call.autoResolutionCeiling = undefined;
    call.automaticSlowFrames = undefined;
    call.hostVideoSnapshot = undefined;
    call.displayQualitySettlingUntil = performance.now() + 5000;
    result(true);
    await setHostEncoding(call, call.lastQuality || autoQuality).catch(() => {});
    return true;
  } catch (error) {
    if (!currentDesktop()) return;
    if (!committed && replacement && call.videoSender?.track === replacement) {
      try {
        if (previous?.readyState !== 'live') throw Error('原显示器已断开。');
        await call.videoSender.replaceTrack(previous);
      } catch {
        call.closeMessage = '无法恢复原显示器，已结束共享。';
        await api.close(call.id).catch(() => {});
        return;
      }
    }
    if (committed) {
      call.closeMessage = '切换后无法确认显示器，已结束共享。';
      await api.close(call.id).catch(() => {});
      return;
    }
    sendHostDisplays(call);
    notice('切换显示器失败：' + errorMessage(error));
    return result(false);
  } finally {
    // Failed switches can keep using the previous cursorless video track.
    if (!committed) {
      replacement?.stop();
      void api.abandonCapture(call.id, targetId).catch(() => {});
    }
    call.switchingDisplay = false;
    if (call.nativeCapture?.failed) void restoreHostVideo(call);
    else syncHostCursor(call);
    if (current === call && committed) void sendHostScreenModes(call);
  }
}

const permissionLabels = { input: '操控', clipboard: '剪贴板', files: '文件' };

function isFileOnly(permissions) {
  return Array.isArray(permissions) && permissions.length === 1 && permissions[0] === 'files';
}

function isTcpOnly(permissions) {
  return Array.isArray(permissions) && permissions.length === 1 && permissions[0] === 'tcp';
}

function showConnectionSettings(device) {
  if (clientLocked()) return;
  notice('');
  pendingPeer = device;
  $('pair-form').hidden = false;
  $('pair-title').textContent = device.name + ' · 连接设置';
  const pin = $('peer-pin');
  pin.value = '';
  pin.required = !device.remembered;
  $('pair-help').textContent = device.remembered ? '可以减少本次权限。增加权限需要在被控电脑生成新配对码并确认。' : '在被控电脑打开「设置 → 常规」，开启被控并点「生成配对码」。';
  for (const permission of Object.keys(permissionLabels)) {
    $('permit-' + permission).checked = device.permissions?.includes(permission) ?? (permission === 'input');
  }
  $('connection-audio-mode').value = device.audioMode || 'synchronized';
  $('save-audio-mode').hidden = !device.remembered;
  $('create-device-shortcut').hidden = !device.remembered || !profile.deviceShortcutsSupported;
  (device.remembered ? $('permit-input') : pin).focus();
}

function keyboardOptionLabel(code) {
  return code.replace(/^(Key|Digit)/, '').replace(/Left$|Right$/, (side) => side === 'Left' ? '（左）' : '（右）');
}

function keyboardMapRow({ source, target }) {
  const row = document.createElement('div');
  row.className = 'keyboard-map-row';
  for (const [title, name, selected] of [['实体按键', 'source', source], ['远端按键', 'target', target]]) {
    const label = document.createElement('label');
    label.textContent = title;
    const select = document.createElement('select');
    select.name = name;
    select.required = true;
    select.append(new Option('请选择', ''));
    for (const [group, keys] of physicalKeyGroups) {
      const options = document.createElement('optgroup');
      options.label = group;
      options.replaceChildren(...keys.map((code) => new Option(keyboardOptionLabel(code), code)));
      select.append(options);
    }
    select.value = selected;
    label.append(select);
    row.append(label);
  }
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = '删除';
  remove.addEventListener('click', () => {
    row.remove();
    $('keyboard-map-add').disabled = false;
  });
  row.append(remove);
  $('keyboard-map-rows').append(row);
  $('keyboard-map-add').disabled = $('keyboard-map-rows').childElementCount >= keyboardMapLimit;
  return row;
}

async function showKeyboardEditor(peer, name, call) {
  if (clientLocked()) return;
  const dialog = $('keyboard-map-dialog');
  if (!peer || dialog.open || keyboardEditor) return;
  const editor = { peer, origin: profile.origin, call };
  keyboardEditor = editor;
  if (call) releaseInput();
  try {
    const rows = await api.keyMapping({ peer, origin: editor.origin });
    if (keyboardEditor !== editor || profile.origin !== editor.origin || (call && current !== call)) return;
    $('keyboard-map-title').textContent = name + ' · 实体键盘映射';
    $('keyboard-map-rows').replaceChildren();
    $('keyboard-map-add').disabled = false;
    $('keyboard-map-error').hidden = true;
    for (const row of rows) keyboardMapRow(row);
    dialog.showModal();
  } finally {
    if (!dialog.open && keyboardEditor === editor) keyboardEditor = undefined;
  }
}

function closeKeyboardEditor() {
  keyboardEditor = undefined;
  $('keyboard-map-dialog').close();
}

function groupOptions() {
  return Object.entries(profile.deviceOrganization.groups).sort((a, b) => a[1].localeCompare(b[1], undefined, { sensitivity: 'base' }));
}

function updateGroupEditor() {
  const group = $('device-group-choice').value;
  const input = $('device-group-name');
  const needsName = !groupEditorPeer || group === 'new';
  $('device-group-name-wrap').hidden = !needsName;
  input.required = needsName;
  input.value = groupEditorPeer ? '' : (profile.deviceOrganization.groups[group] || '');
  $('delete-device-group').hidden = Boolean(groupEditorPeer) || group === 'new';
  $('device-group-error').hidden = true;
}

function openGroupEditor(device) {
  if (clientLocked()) return;
  groupEditorPeer = device?.id;
  $('device-group-title').textContent = device ? device.name + ' · 分组' : '管理分组';
  const select = $('device-group-choice');
  const groups = groupOptions().map(([id, name]) => new Option(name, id));
  const create = new Option('新建分组', 'new');
  if (device) {
    select.replaceChildren(new Option('未分组', ''), ...groups, create);
    select.value = profile.deviceOrganization.assignments[device.id] || '';
  } else {
    select.replaceChildren(create, ...groups);
    select.value = profile.deviceOrganization.groups[groupFilter] ? groupFilter : 'new';
  }
  updateGroupEditor();
  $('device-group-dialog').showModal();
}

async function submitGroupEdit(value) {
  const save = $('save-device-group');
  const remove = $('delete-device-group');
  save.disabled = remove.disabled = true;
  try {
    profile.deviceOrganization = await api.changeDeviceOrganization(value);
    $('device-group-dialog').close();
    renderDevices();
  } catch (error) {
    const message = $('device-group-error');
    message.textContent = errorMessage(error);
    message.hidden = false;
  } finally {
    save.disabled = remove.disabled = false;
  }
}

function renderDevices() {
  if (!profile) return;
  const locked = clientLocked();
  $('add-device').disabled = $('copy-local-id').disabled = locked;
  if (locked) $('local-device-form').hidden = true;
  const { groups, assignments, favorites } = profile.deviceOrganization;
  const filter = $('device-group-filter');
  if (groupFilter !== 'all' && groupFilter !== '' && !Object.hasOwn(groups, groupFilter)) groupFilter = 'all';
  filter.replaceChildren(new Option('全部设备', 'all'), new Option('未分组', ''),
    ...groupOptions().map(([id, name]) => new Option(name, id)));
  filter.value = groupFilter;

  const container = $('devices');
  const starred = new Set(favorites);
  const hidden = new Set(profile.hiddenDevices || []);
  const listed = devices.filter((device) => device.id !== profile.id && !hidden.has(device.id));
  const visible = listed.filter((device) => groupFilter === 'all' || (assignments[device.id] || '') === groupFilter)
    .sort((a, b) => Number(starred.has(b.id)) - Number(starred.has(a.id)));
  renderRemovedDevices(devices.filter((device) => hidden.has(device.id)), locked);
  if (!visible.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = groupFilter === 'all' ? '点「添加设备」，填入对方客户端显示的设备 ID。' : '这个分组还没有设备。';
    container.replaceChildren(empty);
    return;
  }
  container.replaceChildren(...visible.map((device) => {
    const row = document.createElement('div');
    row.className = 'device';
    row.dataset.deviceId = device.id;
    const identity = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = device.name;
    const meta = document.createElement('small');
    const granted = device.controllerPermissions?.map((permission) => permissionLabels[permission]).filter(Boolean) || [];
    const authorization = device.trustedController ? '允许控制本机：观看' + (granted.length ? '、' + granted.join('、') : '') : '';
    meta.textContent = [device.online ? '在线' : '离线', device.id.slice(-10), groups[assignments[device.id]],
      device.remembered ? '可直接连接' : '', authorization].filter(Boolean).join(' · ');
    identity.append(name, meta);
    const actions = document.createElement('div');
    actions.className = 'controls';
    const connect = document.createElement('button');
    connect.type = 'button';
    connect.disabled = !device.online || !!current || !profile.ready || (locked && !device.remembered);
    connect.textContent = device.remembered ? '直接连接' : '配对连接';
    connect.addEventListener('click', run(async () => {
      if (!device.remembered) return showConnectionSettings(device);
      notice('');
      try { await startController(device, '', device.permissions); }
      catch (error) { showConnectionSettings(device); throw error; }
    }));
    actions.append(connect);
    if (device.remembered) {
      if ((device.authorizedPermissions || device.permissions)?.includes('view')) {
        const watch = document.createElement('button');
        watch.type = 'button';
        watch.className = 'view-only-connect';
        watch.disabled = connect.disabled;
        watch.textContent = '观看';
        watch.addEventListener('click', run(async () => {
          notice('');
          await startController(device, '', ['view'], undefined, true);
        }));
        actions.append(watch);
      }
      if ((device.authorizedPermissions || device.permissions)?.includes('files')) {
        const transfer = document.createElement('button');
        transfer.type = 'button';
        transfer.className = 'file-only-connect';
        transfer.disabled = connect.disabled;
        transfer.textContent = '文件传输';
        transfer.addEventListener('click', run(async () => {
          notice('');
          await startController(device, '', ['files']);
        }));
        actions.append(transfer);
      }
      if ((device.authorizedPermissions || device.permissions)?.includes('input')) {
        const tcpOnlyBtn = document.createElement('button');
        tcpOnlyBtn.type = 'button';
        tcpOnlyBtn.className = 'tcp-only-connect';
        tcpOnlyBtn.disabled = connect.disabled;
        tcpOnlyBtn.textContent = '端口映射';
        tcpOnlyBtn.title = '独立 TCP 端口映射（不传输桌面画面）';
        tcpOnlyBtn.addEventListener('click', run(async () => {
          notice('');
          await startController(device, '', ['tcp']);
        }));
        actions.append(tcpOnlyBtn);
      }
      const settings = document.createElement('button');
      settings.type = 'button';
      settings.disabled = locked || connect.disabled;
      settings.textContent = '连接设置';
      settings.addEventListener('click', () => showConnectionSettings(device));
      actions.append(settings);
    }
    if (!device.online && Array.isArray(device.macs) && device.macs.length) {
      const wake = document.createElement('button');
      wake.type = 'button';
      wake.textContent = '远程开机';
      wake.addEventListener('click', run(async () => {
        await api.wake(device.id, device.macs[0]);
        notice('已向局域网发送唤醒包（' + device.macs[0] + '）。');
      }));
      actions.append(wake);
      const onlineRelays = listed.filter((d) => d.online && d.id !== device.id);
      if (onlineRelays.length) {
        const relayBtn = document.createElement('button');
        relayBtn.type = 'button';
        relayBtn.textContent = '代理开机';
        relayBtn.title = `通过在线设备「${onlineRelays[0].name}」代发局域网唤醒包`;
        relayBtn.addEventListener('click', run(async () => {
          const relay = onlineRelays[0];
          await api.wakeRelay(relay.id, device.macs[0]);
          notice(`已请求在线设备「${relay.name}」代发远程开机包（${device.macs[0]}）…`);
        }));
        actions.append(relayBtn);
      }
    }
    const forget = document.createElement('button');
    forget.type = 'button';
    forget.className = 'remove-device';
    forget.disabled = locked;
    forget.textContent = '删除设备';
    forget.addEventListener('click', run(async () => {
      if (!window.confirm(`从这台电脑的列表删除「${device.name} · ${device.id.slice(-10)}」，并清除本机保存的配对授权？可在「已删除设备」恢复显示。`)) return;
      profile.hiddenDevices = await api.forget({ peer: device.id });
      devices = devices.map((entry) => entry.id === device.id ? { id: entry.id, name: entry.name, online: entry.online } : entry);
      if (pendingPeer?.id === device.id) {
        pendingPeer = undefined;
        $('peer-pin').value = '';
        $('pair-form').hidden = true;
      }
      renderDevices();
    }));
    actions.append(forget);
    const rename = document.createElement('button');
    rename.type = 'button';
    rename.disabled = locked;
    rename.textContent = '改名';
    rename.addEventListener('click', () => showLocalDeviceForm(device));
    actions.append(rename);
    const group = document.createElement('button');
    group.type = 'button';
    group.disabled = locked;
    group.textContent = '分组';
    group.setAttribute('aria-label', device.name + '的分组');
    group.addEventListener('click', () => openGroupEditor(device));
    const favorite = document.createElement('button');
    const isFavorite = starred.has(device.id);
    favorite.type = 'button';
    favorite.disabled = locked;
    favorite.className = 'favorite';
    favorite.textContent = isFavorite ? '★' : '☆';
    favorite.title = isFavorite ? '取消收藏' : '收藏';
    favorite.setAttribute('aria-label', '收藏' + device.name);
    favorite.setAttribute('aria-pressed', String(isFavorite));
    favorite.addEventListener('click', run(async () => {
      favorite.disabled = true;
      try {
        profile.deviceOrganization = await api.changeDeviceOrganization({ action: 'favorite', peer: device.id, favorite: !isFavorite });
        renderDevices();
      } finally {
        favorite.disabled = clientLocked();
      }
    }));
    actions.append(group, favorite);
    row.append(identity, actions);
    return row;
  }));
}

function renderRemovedDevices(removed, locked) {
  const panel = $('removed-devices');
  panel.hidden = removed.length === 0;
  if (panel.hidden) panel.open = false;
  $('removed-devices-heading').textContent = `已删除设备（${removed.length}）`;
  $('removed-device-rows').replaceChildren(...removed.map((device) => {
    const row = document.createElement('div');
    row.className = 'device';
    const label = document.createElement('span');
    label.textContent = `${device.name} · ${device.id.slice(-10)}`;
    const restore = document.createElement('button');
    restore.type = 'button';
    restore.textContent = '恢复显示';
    restore.disabled = locked;
    restore.addEventListener('click', run(async () => {
      profile.hiddenDevices = await api.restoreDevice({ peer: device.id });
      groupFilter = 'all';
      renderDevices();
      $('uu-nav-all-devices').click();
    }));
    row.append(label, restore);
    return row;
  }));
}

function iceConfiguration() {
  const urls = Array.isArray(profile?.stuns) && profile.stuns.length ? profile.stuns : [profile?.stun];
  const iceServers = urls.filter((url) => typeof url === 'string' && url.startsWith('stun:')).map((url) => ({ urls: url }));
  return { iceServers, bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' };
}

function showLocalDeviceForm(device) {
  $('pair-form').hidden = true;
  const peer = $('local-device-peer');
  peer.value = device?.id || '';
  peer.readOnly = !!device;
  $('local-device-name').value = device?.name || '';
  $('local-device-form').hidden = false;
  (device ? $('local-device-name') : peer).focus();
}

function routeAllowed(call) {
  return call.directPathVerified === true;
}

function canControl(call, allowSecureAttention = false) {
  return call.permissions.includes('input') && !call.viewOnlyOverride &&
    (allowSecureAttention || (!call.remoteSecureDesktop && !call.hostSecureDesktop && !call.lockedMedia));
}

const outputMuteRequestId = /^[0-9a-f]{32}$/;

function outputMuteRoute(call) {
  return call && current === call && !call.fileOnly && call.establishedReported && routeAllowed(call) &&
    call.verifiedRouteGeneration === call.restartCount && call.rtc.connectionState === 'connected' &&
    isMotionControl(call.channel) && call.channel.protocol === '' && call.channel.readyState === 'open' &&
    !call.restartInProgress && !call.inputRestartPending;
}

function hostOutputAudioLive(call) {
  return outputMuteRoute(call) && !call.hostAudioTrack?.muted && call.hostAudioTrack?.readyState === 'live';
}

function outputMuteStatus(message = '') {
  const status = $('host-output-mute-status');
  status.textContent = message;
  status.hidden = !message;
}

function renderOutputMute(call) {
  if (call !== current) return;
  const button = $('toggle-host-output-mute');
  const host = call?.role === 'host';
  const allowed = call && (host ? !call.outputMuteBlocked && profile.hostOutputMuteAllowed && hostOutputAudioLive(call) :
    outputMuteRoute(call) && canControl(call) && call.remoteOutputMuteAvailable);
  const muted = call?.outputMuteActive === true;
  button.hidden = !allowed && !(host && muted);
  button.disabled = Boolean(call?.outputMuteRequest || call?.outputMuteChanging);
  button.textContent = host ? (muted ? '恢复本机声音' : '静音本机输出') :
    (muted ? '恢复被控电脑声音' : '被控电脑静音');
  button.setAttribute('aria-pressed', String(muted));
}

function publishOutputMute(call, state, request, reason) {
  if (current !== call || call.role !== 'host' || !state) return;
  call.outputMuteActive = state.muted === true;
  renderOutputMute(call);
  const available = state.available === true && hostOutputAudioLive(call) && canControl(call);
  const packet = { type: 'host-output-mute-state', v: 1, available, muted: call.outputMuteActive };
  if (request !== undefined) Object.assign(packet, { request, ok: state.ok === true });
  else if (reason !== undefined) packet.reason = reason;
  else if (!available && !packet.muted && call.outputMuteAdvertised === undefined) return;
  const key = `${packet.available}:${packet.muted}`;
  if ((request !== undefined || reason !== undefined || call.outputMuteAdvertised !== key) && sendData(call, packet))
    call.outputMuteAdvertised = key;
}

async function refreshHostOutputMute(call, force = false, audioPresent = false) {
  if (current !== call || call.role !== 'host' || call.fileOnly) return;
  const live = !force && hostOutputAudioLive(call);
  if (!live) {
    renderOutputMute(call);
  }
  if (!profile.hostOutputMuteAllowed && !call.outputMuteActive && !call.outputMuteChanging) return;
  const state = await api.renewHostOutputMute(call.id, live, audioPresent).catch(() => null);
  if (current === call) publishOutputMute(call, state);
}

async function changeHostOutputMute(call, muted, request) {
  if (current !== call || call.role !== 'host') return;
  const remote = request !== undefined;
  if (call.outputMuteChanging) {
    if (remote) sendData(call, { type: 'host-output-mute-state', v: 1, request, ok: false,
      available: call.outputMuteAdvertised?.startsWith('true:') === true, muted: call.outputMuteActive === true });
    return;
  }
  call.outputMuteChanging = true;
  renderOutputMute(call);
  try {
    const audioWasPresent = performance.now() - (call.outputAudioAt ?? -Infinity) < 1600;
    const state = await api.hostOutputMute(call.id, muted, remote, audioWasPresent).catch(() => null);
    if (current !== call) return;
    publishOutputMute(call, state || { available: false, muted: call.outputMuteActive }, request);
    if (!remote) outputMuteStatus(state?.ok ? '' : '无法更改本机静音，请检查 Windows 声音设置。');
  } finally {
    call.outputMuteChanging = false;
    renderOutputMute(call);
  }
}

function receiveOutputMuteState(call, event) {
  if (call.role !== 'controller' || !outputMuteRoute(call) || event.v !== 1 ||
      typeof event.available !== 'boolean' || typeof event.muted !== 'boolean') return;
  if (event.request !== undefined) {
    const pending = call.outputMuteRequest;
    if (!pending || pending.id !== event.request || typeof event.ok !== 'boolean') return;
    clearTimeout(pending.timer);
    call.outputMuteRequest = undefined;
    outputMuteStatus(event.ok ? '' : '被控电脑无法更改静音。');
  }
  call.remoteOutputMuteAvailable = event.available;
  call.outputMuteActive = event.muted;
  if (event.reason === 'audio-lost') outputMuteStatus('静音后被控电脑检测不到系统声音，已恢复输出。');
  if (event.reason === 'device-change') outputMuteStatus('被控电脑的输出设备已切换。');
  if (event.reason === 'restore-failed') outputMuteStatus('被控电脑无法恢复声音，请检查它的 Windows 声音设置。');
  renderOutputMute(call);
}

function clearOutputMuteRoute(call) {
  if (call.role === 'host') {
    void refreshHostOutputMute(call, true);
    return;
  }
  clearTimeout(call.outputMuteRequest?.timer);
  call.outputMuteRequest = undefined;
  call.remoteOutputMuteAvailable = false;
  call.outputMuteActive = false;
  outputMuteStatus();
  renderOutputMute(call);
}

function canUseClipboard(call) {
  return current === call && !call.viewOnlyOverride && !call.remoteSecureDesktop && !call.hostSecureDesktop && call.permissions.includes('clipboard') &&
    routeAllowed(call) && call.channel?.readyState === 'open';
}

function remoteFolderRouteReady(call) {
  const channel = call.fileChannel;
  return current === call && channel?.readyState === 'open' && isMotionControl(channel) && channel.protocol === '' &&
    call.permissions.includes('files') && !call.viewOnlyOverride && routeAllowed(call) &&
    call.verifiedRouteGeneration === call.restartCount && call.rtc.connectionState === 'connected' &&
    !call.restartInProgress && !call.inputRestartPending && !call.remoteFolderBlocked &&
    !call.mini && !call.miniTransition;
}

function refreshRemoteFolderRoute(call, forceOff = false) {
  if (!call?.fileChannel) return;
  const verified = !forceOff && remoteFolderRouteReady(call);
  if (call.role === 'host' || call.role === 'controller') {
    const previous = call.remoteFolderRoute;
    const generation = call.restartCount;
    if ((verified || previous) && (previous?.verified !== verified || previous?.generation !== generation ||
        (verified && previous.retryAfter !== undefined && performance.now() >= previous.retryAfter))) {
      const sequence = (previous?.sequence || 0) + 1;
      const route = { generation, sequence, verified, accepted: false };
      call.remoteFolderRoute = route;
      void api.setRemoteFolderRoute({ id: call.id, verified, generation, sequence }).catch(() => false).then((accepted) => {
        if (call.remoteFolderRoute !== route || !verified || !remoteFolderRouteReady(call)) return;
        route.accepted = accepted === true;
        if (!route.accepted) route.retryAfter = performance.now() + 1000;
        call.files?.refreshBrowse();
      });
    }
  }
  call.files?.refreshBrowse();
}

function setRemoteFolderAvailability(call, available) {
  if (call !== current || call.role !== 'controller') return;
  $('browse-remote-files').hidden = !available;
  if (!available) remoteFolderBrowser?.close(call);
}

function powerRouteReady(call) {
  return call && current === call && !call.fileOnly && canControl(call, true) && call.establishedReported &&
    routeAllowed(call) && call.verifiedRouteGeneration === call.restartCount && isMotionControl(call.channel) &&
    call.rtc.connectionState === 'connected' && !call.restartInProgress && !call.inputRestartPending &&
    !call.switchingDisplay && !call.displaySwitch && !call.screenModePending && !call.mini && !call.miniTransition;
}

function windowsSignInReady(call) {
  return call?.role === 'controller' && call.remoteSecureDesktop && call.remoteWindowsSignIn &&
    !call.windowsSignInPending && powerRouteReady(call);
}

async function announceSecureDesktop(call) {
  const locked = Boolean(call.hostSecureDesktop || call.lockedMedia);
  const revision = call.desktopRevision;
  const canSignIn = call.hostSecureDesktop && call.permissions.includes('input') &&
    await api.windowsSignIn(call.id).catch(() => false);
  if (current === call && call.desktopRevision === revision) {
    sendData(call, { type: 'secure-desktop-state', locked, canSignIn: canSignIn === true || undefined });
  }
}

function sendWindowsSignIn(call, password) {
  if (!windowsSignInReady(call) || typeof password !== 'string' || !password.length || password.length > 128 ||
      password.includes('\0') || !sendData(call, { type: 'windows-sign-in', password })) return false;
  call.windowsSignInPending = setTimeout(() => {
    call.windowsSignInPending = undefined;
    if (current === call && call.remoteSecureDesktop) {
      void api.windowsPassword(call.id, null).catch(() => {});
      showPowerStatus('Windows 未解锁，请重新输入账户密码。');
      refreshViewingMode(call);
    }
  }, 15_000);
  showPowerStatus('正在等待 Windows 验证账户密码…');
  refreshViewingMode(call);
  return true;
}

function closeWindowsSignInDialog() {
  $('windows-sign-in-password').value = '';
  $('windows-sign-in-remember').checked = false;
  $('windows-sign-in-dialog').close();
}

function showPowerStatus(message) {
  const status = $('remote-power-status');
  status.textContent = message;
  status.hidden = !message;
}

function clearPendingPower(call) {
  if (!call.pendingPower) return;
  clearTimeout(call.pendingPower.timeout);
  call.pendingPower = undefined;
  if (current === call) {
    $('remote-power').disabled = false;
    showPowerStatus('');
  }
}

function closePowerDialog() {
  powerDialog = undefined;
  $('remote-power-dialog').close();
}

function openPowerDialog() {
  const call = current;
  if (!powerRouteReady(call) || call.role !== 'controller' || call.pendingPower || powerDialog) return;
  releaseInput();
  powerDialog = { call, generation: call.restartCount };
  for (const action of ['lock', 'taskmgr', 'desktop', 'windows', 'restart', 'shutdown']) {
    $('remote-power-' + action).hidden = call.remoteSecureDesktop === true;
  }
  $('remote-power-choices').hidden = false;
  $('remote-power-question').hidden = true;
  $('remote-power-confirm').hidden = true;
  $('remote-power-dialog').showModal();
}

function selectPowerAction(action) {
  if (!powerDialog || !powerRouteReady(powerDialog.call)) return closePowerDialog();
  if (powerDialog.call.remoteSecureDesktop && action !== 'cad') return closePowerDialog();
  powerDialog.action = action;
  $('remote-power-choices').hidden = true;
  $('remote-power-question').hidden = false;
  $('remote-power-question').textContent = action === 'lock' ? '立即锁定被控电脑？' :
    action === 'cad' ? '向被控电脑发送 Ctrl+Alt+Del 安全注意序列？（需安装辅助服务）' :
    `被控电脑将在 5 秒后${powerActions.get(action)}。确认继续？`;
  $('remote-power-confirm').hidden = false;
  $('remote-power-cancel').focus();
}

function confirmPowerAction() {
  const state = powerDialog;
  if (!state?.action) return;
  closePowerDialog();
  const { call, action, generation } = state;
  if (!powerRouteReady(call) || call.restartCount !== generation || call.pendingPower) return;
  if (call.remoteSecureDesktop && action !== 'cad') return;
  const request = call.powerRequestVersion === 1
    ? Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('')
    : undefined;
  const label = powerActions.get(action);
  if (!sendData(call, { type: 'power', action, request })) {
    showPowerStatus(`${label}请求未发出，请检查连接。`);
    return;
  }
  const pending = { action, request, generation, timeout: setTimeout(() => {
    if (current !== call || call.pendingPower !== pending) return;
    clearPendingPower(call);
    showPowerStatus(`未收到${label}确认，请先检查被控电脑状态。`);
  }, 5000) };
  call.pendingPower = pending;
  $('remote-power').disabled = true;
  showPowerStatus(`等待被控电脑确认${label}请求…`);
}

function isViewingOnly(call) {
  return Boolean(call && (call.viewOnlyOverride || (call.permissions.length === 1 && call.permissions[0] === 'view')));
}

function viewerAnnotationRoute(call) {
  return current === call && isViewingOnly(call) && call.role === 'controller' && !call.fileOnly &&
    call.permissions.includes('view') && profile?.ready !== false && routeAllowed(call) &&
    call.verifiedRouteGeneration === call.restartCount && call.rtc.connectionState === 'connected' &&
    !call.restartInProgress && !call.inputRestartPending && !call.displaySwitch && !call.mini && !call.privacyActive &&
    typeof call.displayId === 'string' && call.channel?.readyState === 'open' && isMotionControl(call.channel);
}

function setViewerAnnotationStatus(shared) {
  sessionSection.dispatchEvent(new CustomEvent('view-ink-status', { detail: { shared } }));
}

function stopViewerAnnotation(call, exitTools = false) {
  if (call?.role !== 'controller') return;
  const ink = call.viewerAnnotation;
  if (ink) {
    call.viewerAnnotation = undefined;
    clearTimeout(ink.timer);
    if (ink.helloSent) sendData(call, { type: 'view-ink-end', v: 1, request: ink.request });
    if (current === call) setViewerAnnotationStatus(false);
  }
  if (exitTools && current === call) sessionSection.dispatchEvent(new CustomEvent('view-ink-reset'));
}

function startViewerAnnotation(call) {
  if (!call || call.role !== 'controller' || !isViewingOnly(call) || call.mini || call.displaySwitch) return;
  stopViewerAnnotation(call);
  const request = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const ink = { request, generation: call.restartCount, deadline: performance.now() + 2500, attempts: 0, seq: 0 };
  call.viewerAnnotation = ink;
  const hello = () => {
    if (current !== call || call.viewerAnnotation !== ink || ink.epoch || ink.generation !== call.restartCount ||
        performance.now() >= ink.deadline) return;
    if (viewerAnnotationRoute(call) && sendData(call, { type: 'view-ink-hello', v: 1, request })) {
      ink.helloSent = true;
      ink.attempts++;
    }
    if (ink.attempts < 3) ink.timer = setTimeout(hello, ink.helloSent ? 800 : 200);
  };
  hello();
}

function flushViewerAnnotation(call, ink) {
  if (call.viewerAnnotation !== ink || ink.timer !== undefined || !ink.epoch || !ink.points) return;
  const send = () => {
    ink.timer = undefined;
    if (!viewerAnnotationRoute(call) || call.viewerAnnotation !== ink || call.displayId !== ink.display ||
        call.restartCount !== ink.generation) {
      stopViewerAnnotation(call, true);
      return;
    }
    const source = ink.points;
    const count = Math.min(128, source.length);
    const points = Array.from({ length: count }, (_, index) => {
      const point = source[count === 1 ? 0 : Math.round(index * (source.length - 1) / (count - 1))];
      return point.map((coordinate) => Math.round(coordinate * 4095));
    });
    if (!sendData(call, { type: 'view-ink', v: 1, epoch: ink.epoch, display: ink.display, seq: ink.seq + 1, points })) {
      ink.timer = setTimeout(send, 125);
      return;
    }
    ink.seq++;
    ink.lastSent = performance.now();
    ink.points = undefined;
  };
  const delay = 125 - (performance.now() - (ink.lastSent ?? -Infinity));
  if (delay > 0) ink.timer = setTimeout(send, delay);
  else send();
}

function receiveViewerAnnotation(call, event, channel, length) {
  const ink = call.viewerAnnotation;
  if (!ink || call.role !== 'controller' || !ink.helloSent || channel !== call.channel || length > 240 ||
      event.v !== 1 || event.request !== ink.request || ink.generation !== call.restartCount) return;
  if (event.type === 'view-ink-stop') {
    ink.helloSent = false;
    stopViewerAnnotation(call, true);
    return;
  }
  if (!viewerAnnotationRoute(call) || ink.epoch || performance.now() >= ink.deadline ||
      event.display !== call.displayId || typeof event.epoch !== 'string' || !/^[a-f0-9]{32}$/.test(event.epoch)) return;
  clearTimeout(ink.timer);
  ink.timer = undefined;
  ink.epoch = event.epoch;
  ink.display = event.display;
  setViewerAnnotationStatus(true);
  flushViewerAnnotation(call, ink);
}

sessionSection.addEventListener('view-ink-tool', ({ detail }) => {
  if (detail?.active) startViewerAnnotation(current);
  else stopViewerAnnotation(current);
});

sessionSection.addEventListener('view-ink-points', ({ detail }) => {
  const call = current;
  const ink = call?.viewerAnnotation;
  if (!ink) return;
  ink.points = detail.points;
  flushViewerAnnotation(call, ink);
});

function refreshViewingMode(call) {
  if (call !== current) return;
  const enabled = isViewingOnly(call);
  sessionSection.classList.toggle('view-only', enabled);
  const controller = call?.role === 'controller' && !call.fileOnly;
  const ready = Boolean(call && routeAllowed(call) && call.channel?.readyState === 'open');
  if (controller && (!enabled || !ready || call.rtc.connectionState !== 'connected')) stopViewerAnnotation(call, true);
  const canOperate = controller && ready && canControl(call);
  $('toggle-view-only').hidden = !(controller && call.permissions.includes('input'));
  $('toggle-view-only').disabled = Boolean(call?.screenModePending);
  $('toggle-view-only').textContent = call?.viewOnlyOverride ? '恢复操控' : '切换仅观看';
  const powerReady = controller && powerRouteReady(call);
  $('remote-power').hidden = !powerReady;
  $('remote-power').disabled = Boolean(call?.pendingPower);
  $('windows-sign-in').hidden = !windowsSignInReady(call);
  if (!powerReady && powerDialog && powerDialog.call === call) closePowerDialog();
  $('session-key-map').hidden = !canOperate;
  $('toggle-privacy').hidden = !(ready && (canOperate || call.role === 'host'));
  $('send-clipboard').hidden = !(call && canUseClipboard(call));
  sessionSection.dispatchEvent(new CustomEvent('view-only-change', { detail: {
    enabled, displayId: call?.displayId, sessionId: call?.id, role: call?.role
  } }));
}

function sendViewingMode(call, force = false) {
  if (call.role !== 'controller' || !call.permissions.includes('input') || typeof call.viewOnlyOverride !== 'boolean') return;
  const now = performance.now();
  if ((force || now - (call.lastViewOnlySentAt ?? -Infinity) >= 2000) &&
      sendData(call, { type: 'view-only-state', enabled: call.viewOnlyOverride })) call.lastViewOnlySentAt = now;
}

function setViewingMode(call, enabled) {
  if (Boolean(call.viewOnlyOverride) === enabled) return;
  call.viewOnlyOverride = enabled;
  call.clipboardRevision = (call.clipboardRevision || 0) + 1;
  if (enabled && call.role === 'controller') {
    releaseInput();
    if (keyboardEditor?.call === call) closeKeyboardEditor();
    if (remoteAppDialog?.call === call) closeRemoteAppDialog();
    sessionSection.classList.remove('file-drop-active');
  }
  if (enabled && call.role === 'host') suspendHostMotion(call, true);
  if (enabled && call.role === 'host') revokeHostPreviewInput(call);
  void api.setViewOnly(call.id, enabled).catch(() => {});
  if (!enabled && call.role === 'host') stopHostAnnotation(call, true);
  sendViewingMode(call, true);
  call.imageClipboard?.refresh();
  call.files?.refresh();
  refreshRemoteFolderRoute(call);
  call.remoteApps?.refresh();
  refreshScreenModes(call);
  refreshViewingMode(call);
  if (call.role === 'host') void refreshHostOutputMute(call);
  else renderOutputMute(call);
  if (call.role === 'controller') refreshPreview(call);
}

function hostAnnotationRoute(call) {
  return current === call && call.role === 'host' && !call.fileOnly && call.permissions.includes('view') && isViewingOnly(call) &&
    call.rtc.connectionState === 'connected' && routeAllowed(call) && call.verifiedRouteGeneration === call.restartCount &&
    isMotionControl(call.channel) && call.channel.protocol === '' && !call.restartInProgress && !call.inputRestartPending &&
    !call.switchingDisplay && !call.privacyChanging && !call.privacyActive && call.videoSender?.track?.readyState === 'live';
}

function stopHostAnnotation(call, notify = false) {
  const ink = call.hostInk;
  if (!ink) return;
  call.hostInk = undefined;
  void api.closeHostInk({ id: call.id, request: ink.request }).catch(() => {});
  if (notify) sendData(call, { type: 'view-ink-stop', v: 1, request: ink.request });
}

function sendHostAnnotationReady(call, ink) {
  const now = performance.now();
  if (ink.epoch && now - (ink.lastReadyAt ?? -Infinity) >= 350 &&
      sendData(call, { type: 'view-ink-ready', v: 1, request: ink.request, epoch: ink.epoch, display: ink.display })) {
    ink.lastReadyAt = now;
  }
}

async function receiveHostAnnotation(call, event, size) {
  if (call.role !== 'host' || !isMotionControl(call.channel) || call.channel.protocol !== '' || event.v !== 1) return;
  if (event.type === 'view-ink-end' && size <= 160 && call.hostInk?.request === event.request) {
    stopHostAnnotation(call);
    return;
  }
  if (!hostAnnotationRoute(call)) return;

  if (event.type === 'view-ink-hello') {
    if (size > 160 || typeof event.request !== 'string' || !/^[0-9a-f]{32}$/.test(event.request)) return;
    const previous = call.hostInk;
    if (previous?.request === event.request) {
      sendHostAnnotationReady(call, previous);
      return;
    }
    const now = performance.now();
    if (previous || now - (call.lastHostInkOpenedAt ?? -Infinity) < 750) return;
    call.lastHostInkOpenedAt = now;
    const ink = { request: event.request, display: call.displayId, generation: call.restartCount, seq: 0, allowance: 4, updatedAt: now };
    call.hostInk = ink;
    const { request, display, generation } = ink;
    const opened = await api.openHostInk({ id: call.id, request, display, generation }).catch(() => null);
    if (call.hostInk !== ink) return;
    if (!hostAnnotationRoute(call) || call.displayId !== display || call.restartCount !== generation) {
      stopHostAnnotation(call, true);
      return;
    }
    if (!opened) {
      stopHostAnnotation(call);
      return;
    }
    ink.epoch = opened.epoch;
    sendHostAnnotationReady(call, ink);
    return;
  }

  const ink = call.hostInk;
  const { display, epoch, seq, points } = event;
  if (event.type !== 'view-ink' || size > 2048 || !ink?.epoch || ink.epoch !== epoch || ink.display !== display ||
      display !== call.displayId || ink.generation !== call.restartCount || !Number.isSafeInteger(seq) ||
      seq <= ink.seq || seq > 0xffffffff || !Array.isArray(points) || points.length > 128 || !points.every((point) =>
        Array.isArray(point) && point.length === 2 && point.every((coordinate) =>
          Number.isInteger(coordinate) && coordinate >= 0 && coordinate <= 4095))) return;
  const now = performance.now();
  ink.seq = seq;
  ink.allowance = Math.min(4, ink.allowance + (now - ink.updatedAt) * .008);
  ink.updatedAt = now;
  if (ink.allowance < 1 && (points.length || !ink.visible)) return;
  ink.allowance = Math.max(0, ink.allowance - 1);
  ink.visible = points.length > 0;
  void api.applyHostInk({ id: call.id, display, epoch, seq, points }).catch(() => {});
}

function canEnterMini(call) {
  return Boolean(call && call === current && call.role === 'controller' && !call.fileOnly &&
    call.permissions.includes('view') && routeAllowed(call) && call.verifiedRouteGeneration === call.restartCount &&
    call.rtc.connectionState === 'connected' && !call.restartInProgress && !call.displaySwitch && !call.screenModePending &&
    call.channel?.readyState === 'open' && video.srcObject && video.videoWidth > 0 &&
    video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA);
}

function updateMiniControls(call = current) {
  $('session-mini').hidden = !canEnterMini(call);
  $('session-mini').disabled = Boolean(call?.miniTransition);
  $('mini-mute').hidden = $('toggle-mute').hidden;
  $('mini-mute').textContent = video.muted ? '取消静音' : '静音';
}

function showMiniLayout(call, enabled) {
  call.mini = enabled;
  if (current !== call) return;
  if (enabled) stopViewerAnnotation(call, true);
  if (enabled) closeAllPreviewWindows();
  if (enabled) remoteFolderBrowser?.close(call);
  refreshRemoteFolderRoute(call);
  document.body.classList.toggle('session-mini', enabled);
  $('mini-controls').hidden = !enabled;
  video.tabIndex = enabled ? -1 : 0;
  updateMiniControls(call);
  if (enabled) $('mini-return').focus();
}

function invalidateMiniRoute(call) {
  if (!call?.miniRoute) return;
  call.miniRoute = false;
  const sequence = ++call.miniSequence;
  // Block input until the native window has left mini mode.
  const transition = {};
  call.miniTransition = transition;
  void api.setSessionMiniRoute(call.id, false, sequence, call.restartCount).then(() => {
    if (current === call && call.miniTransition === transition) showMiniLayout(call, false);
  }).catch(() => {}).finally(() => {
    if (call.miniTransition === transition) call.miniTransition = undefined;
    if (current === call) updateMiniControls(call);
  });
}

async function toggleSessionMini() {
  const call = current;
  if (!call || call.miniTransition) return;
  if (call.mini) {
    call.miniTransition = true;
    try {
      await api.setSessionMini(call.id, false);
      if (current === call) showMiniLayout(call, false);
    } finally {
      call.miniTransition = undefined;
      if (current === call) updateMiniControls(call);
    }
    return;
  }
  if (!canEnterMini(call)) return;
  const transition = {};
  call.miniTransition = transition;
  try {
    releaseInput();
    if (call.resetRemoteInput) {
      notice('正在释放远程输入，请重试小窗模式。');
      return;
    }
    if (keyboardEditor?.call === call) closeKeyboardEditor();
    if (remoteAppDialog) closeRemoteAppDialog();
    if ($('device-group-dialog').open) $('device-group-dialog').close();
    if (document.fullscreenElement) await document.exitFullscreen();
    if (document.pictureInPictureElement === secondaryVideo) await document.exitPictureInPicture();
    if (!canEnterMini(call)) return;
    const generation = call.restartCount;
    const sequence = (call.miniSequence || 0) + 1;
    call.miniSequence = sequence;
    call.miniRoute = true;
    if (!await api.setSessionMiniRoute(call.id, true, sequence, generation) || !canEnterMini(call) ||
        !call.miniRoute || call.restartCount !== generation) return;
    const enabled = await api.setSessionMini(call.id, true, Number($('mini-opacity').value));
    if (enabled && canEnterMini(call) && call.miniRoute && call.restartCount === generation) showMiniLayout(call, true);
    else if (enabled) await api.setSessionMini(call.id, false);
    else if (current === call) notice('当前窗口暂时无法进入小窗模式。');
  } finally {
    if (call.miniTransition === transition) call.miniTransition = undefined;
    if (current === call) updateMiniControls(call);
  }
}

function controllerPreviewSlots(call) {
  return call?.previewSlots || [];
}

function anyPreviewRequest(call) {
  return controllerPreviewSlots(call).some((slot) => Boolean(slot.request));
}

function previewSlotForDisplay(call, displayId) {
  return controllerPreviewSlots(call).find((slot) => slot.displayId === displayId || slot.request?.target === displayId);
}

function requestControllerPreviewSlot(call, slot, target, autoDetach = false) {
  if (!call || !slot?.supported || slot.request || call.displaySwitch || call.screenModePending || call.privacyActive) return false;
  if (target && (!call.remoteDisplays?.some((display) => display.id === target && target !== call.displayId) ||
      controllerPreviewSlots(call).some((other) => other !== slot && (other.displayId === target || other.request?.target === target)))) {
    return false;
  }
  const request = (call.previewSequence || 0) + 1;
  if (!sendData(call, { type: 'preview-display', display: target, request, inputVersion: 1, slot: slot.index })) {
    refreshPreview(call);
    return false;
  }
  clearPreviewControllerBinding(call, slot);
  if (!target) {
    slot.autoDetach = false;
    previewWindows.get(slot.index)?.close();
  } else if (autoDetach) {
    slot.autoDetach = true;
  }
  call.previewSequence = request;
  slot.request = { request, target, timeout: setTimeout(() => {
    if (current !== call || slot.request?.request !== request) return;
    slot.request = undefined;
    slot.autoDetach = false;
    refreshPreview(call);
    notice('未收到副屏预览确认，可以重试。');
  }, 10_000) };
  refreshPreview(call);
  return true;
}

function renderDisplayTabs(call) {
  const bar = $('display-tabs');
  if (!bar) return;
  const list = call?.remoteDisplays || [];
  if (call?.role !== 'controller' || call.fileOnly || list.length < 2) {
    bar.hidden = true;
    bar.replaceChildren();
    return;
  }
  bar.hidden = false;
  bar.replaceChildren(...list.slice(0, 5).map((item) => {
    const group = document.createElement('span');
    group.className = 'display-tab';
    const switchBtn = document.createElement('button');
    switchBtn.type = 'button';
    switchBtn.textContent = item.label;
    if (item.id === call.displayId) switchBtn.classList.add('active');
    switchBtn.addEventListener('click', () => {
      if (item.id === call.displayId) return;
      $('remote-display').value = item.id;
      $('remote-display').dispatchEvent(new Event('change'));
    });
    group.append(switchBtn);
    if (item.id !== call.displayId && call.previewSupported) {
      const existing = previewSlotForDisplay(call, item.id);
      const winOpen = existing ? Boolean(previewWindows.get(existing.index)?.isOpen()) : false;
      const detachBtn = document.createElement('button');
      detachBtn.type = 'button';
      detachBtn.title = winOpen ? '关闭此屏幕独立窗口' : '独立窗口预览并操控此屏幕';
      detachBtn.textContent = winOpen ? '●' : existing?.request ? '…' : '↗';
      detachBtn.addEventListener('click', () => {
        if (existing && winOpen) {
          previewWindows.get(existing.index)?.close();
          if (existing.index > 0 && existing.displayId) requestControllerPreviewSlot(call, existing, '', false);
          return;
        }
        if (existing?.index === 0 && existing.displayId === item.id && !$('detach-preview').hidden) {
          $('detach-preview').click();
          return;
        }
        if (existing?.displayId === item.id && existing.media) {
          openPreviewWindowForSlot(call, existing);
          return;
        }
        const freeSlot = controllerPreviewSlots(call).find((s) => s.supported && !s.displayId && !s.request) ||
          controllerPreviewSlots(call).find((s) => s.supported && s.index === 0 && !s.request);
        if (!freeSlot) {
          notice('最多同时预览 4 个副屏（含主屏共 5 屏）。');
          return;
        }
        requestControllerPreviewSlot(call, freeSlot, item.id, true);
      });
      group.append(detachBtn);
    }
    return group;
  }));
}

function refreshPreview(call) {
  renderDisplayTabs(call);
  const slot0 = controllerPreviewSlots(call)[0];
  const select = $('preview-display');
  const otherPreviewIds = new Set(controllerPreviewSlots(call).slice(1).map((s) => s.displayId || s.request?.target).filter(Boolean));
  const available = call.remoteDisplays?.filter((display) => display.id !== call.displayId && !otherPreviewIds.has(display.id)) || [];
  const option = (id, label) => new Option(label, id);
  select.replaceChildren(option('', '关闭'), ...available.map((display) => option(display.id, display.label)));
  const display = available.find((item) => item.id === slot0?.displayId);
  const online = routeAllowed(call) && call.channel?.readyState === 'open';
  $('preview-display-wrap').hidden = !slot0?.supported || available.length === 0;
  select.value = slot0?.request?.target ?? display?.id ?? '';
  select.disabled = !online || Boolean(slot0?.request || call.displaySwitch || call.screenModePending || call.privacyActive);
  const show = Boolean(online && slot0?.supported && display && slot0.media && !call.privacyActive &&
    !slot0.request && !call.displaySwitch && !call.screenModePending);
  $('secondary-panel').hidden = !show;
  $('session-displays').classList.toggle('has-secondary', show);
  $('secondary-label').textContent = display ? `${display.label} · 仅观看` : '';
  if (secondaryVideo.srcObject !== (show ? slot0.media : null)) {
    if (!show && document.pictureInPictureElement === secondaryVideo) document.exitPictureInPicture().catch(() => {});
    secondaryVideo.srcObject = show ? slot0.media : null;
    if (show) secondaryVideo.play().catch(() => {});
  }
  refreshPreviewWindow(call);
}

function previewControllerInputReady(binding) {
  const call = binding?.call;
  const slot = binding?.slot;
  return Boolean(call && slot && current === call && slot.inputBinding === binding && slot.displayId === binding.display &&
    call.verifiedRouteGeneration === binding.generation && binding.generation === call.restartCount &&
    call.rtc.connectionState === 'connected' && routeAllowed(call) && isMotionControl(call.channel) && canControl(call) &&
    !slot.request && !call.displaySwitch && !call.screenModePending && !call.restartInProgress &&
    !call.privacyActive && !call.mini && !call.miniTransition && keyboardEditor?.call !== call && remoteAppDialog?.call !== call);
}

function releasePreviewControllerInput(binding) {
  if (binding && binding.call.previewInputOwner === binding) releaseInput();
}

function sendPreviewControllerInput(binding, event) {
  if (!previewControllerInputReady(binding) || binding.call.previewInputOwner !== binding) return false;
  if (event.type === 'move' && binding.call.channel.bufferedAmount > 2048) return false;
  return sendData(binding.call, { type: 'display-input', v: 1, display: binding.display, token: binding.token, event });
}

function clearPreviewControllerBinding(call, targetSlot = null) {
  const slots = targetSlot ? [targetSlot] : controllerPreviewSlots(call);
  for (const slot of slots) {
    if (!slot.inputBinding) continue;
    releasePreviewControllerInput(slot.inputBinding);
    slot.inputBinding = undefined;
  }
}

function updatePreviewControllerBinding(call, slot, state) {
  const token = state.inputToken;
  if (!/^[0-9a-f]{32}$/.test(typeof token === 'string' ? token : '') ||
      !state.display || state.display !== slot.displayId || state.display === call.displayId || !canControl(call)) {
    clearPreviewControllerBinding(call, slot);
  } else if (slot.inputBinding?.token !== token || slot.inputBinding.display !== state.display) {
    clearPreviewControllerBinding(call, slot);
    slot.inputBinding = { call, slot, token, display: state.display, generation: call.restartCount };
  }
}

function openPreviewWindowForSlot(call, slot) {
  let child = previewWindows.get(slot.index);
  if (!child) {
    child = makePreviewControllerWindow(slot.index);
    previewWindows.set(slot.index, child);
  }
  if (!child.open()) {
    notice('无法打开副屏独立窗口。');
    return false;
  }
  refreshPreviewWindow(call);
  return true;
}

function refreshPreviewWindow(call = current) {
  if (current !== call) return;
  const slot0 = controllerPreviewSlots(call)[0];
  const open0 = Boolean(previewWindows.get(0)?.isOpen());
  const hasStream0 = call?.role === 'controller' && Boolean(secondaryVideo.srcObject) && !call.restartInProgress &&
    !call.mini && !slot0?.request && !call.displaySwitch && !call.screenModePending &&
    !call.privacyActive && routeAllowed(call) && call.rtc.connectionState === 'connected';
  const canOpen0 = hasStream0 && (open0 || secondaryVideo.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA);
  $('detach-preview').hidden = !canOpen0 || (!open0 && document.pictureInPictureElement === secondaryVideo);
  $('detach-preview').textContent = open0 ? '返回并排' : '独立窗口';
  $('pip-preview').hidden = !canOpen0 || open0 || !document.pictureInPictureEnabled;
  $('session-displays').classList.toggle('secondary-detached', open0 || document.pictureInPictureElement === secondaryVideo);
  for (const slot of controllerPreviewSlots(call)) {
    const child = previewWindows.get(slot.index);
    if (!child?.isOpen()) continue;
    const stream = slot.index === 0 ? secondaryVideo.srcObject : slot.media;
    const hasStream = call?.role === 'controller' && Boolean(stream) && Boolean(slot.displayId) && !call.restartInProgress &&
      !call.mini && !slot.request && !call.displaySwitch && !call.screenModePending &&
      !call.privacyActive && routeAllowed(call) && call.rtc.connectionState === 'connected';
    const label = call?.remoteDisplays?.find(({ id }) => id === slot.displayId)?.label;
    const binding = slot.inputBinding;
    child.update({
      stream: hasStream ? stream : null,
      label,
      mode: hasStream ? (previewControllerInputReady(binding) ? 'control' : 'view') : 'waiting',
      binding
    });
  }
}

function makePreviewControllerWindow(slotIndex = 0) {
  const frameName = slotIndex === 0 ? 'remote-preview' : `remote-preview-${slotIndex}`;
  return createPreviewWindow({
    frameName,
    claim(binding) {
      if (!previewControllerInputReady(binding)) return false;
      const { call } = binding;
      if (call.previewInputOwner === binding) return true;
      releaseInput();
      if (call.resetRemoteInput) return false;
      call.previewInputOwner = binding;
      return true;
    },
    send: sendPreviewControllerInput,
    keyDown: (binding, code, repeat) => previewControllerInputReady(binding) && binding.call.previewInputOwner === binding &&
      binding.call.previewKeyboard?.down(code, repeat),
    keyUp: (binding, code) => previewControllerInputReady(binding) && binding.call.previewInputOwner === binding &&
      binding.call.previewKeyboard?.up(code),
    release: releasePreviewControllerInput,
    localKeys: (event, down) => applyLocalShortcut(event, down, previewShortcutInput),
    setWindowOptions: (name, opts) => void api.setPreviewWindowOptions({ frameName: name, ...opts }).catch(() => {}),
    closed: () => {
      if (slotIndex > 0 && current?.role === 'controller') {
        const slot = controllerPreviewSlots(current)[slotIndex];
        if (slot?.displayId && !slot.request) requestControllerPreviewSlot(current, slot, '', false);
      }
      refreshPreview(current);
    }
  });
}

function sendData(call, message) {
  if (current !== call || !routeAllowed(call) || call.channel?.readyState !== 'open' || call.channel.bufferedAmount > 32768) return false;
  try {
    call.channel.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

const quickSystemChords = {
  taskManager: ['ControlLeft', 'ShiftLeft', 'Escape'],
  showDesktop: ['MetaLeft', 'KeyD'],
  showWindows: ['MetaLeft', 'Tab']
};

function sendQuickSystemAction(call, action) {
  const keys = quickSystemChords[action];
  if (!keys || !call || current !== call || call.role !== 'controller' || !canControl(call) || !routeAllowed(call)) return false;
  releaseInput();
  if (!sendData(call, { type: 'chord', keys })) return false;
  notice(action === 'taskManager' ? '已发送打开任务管理器（Ctrl+Shift+Esc）。' :
    action === 'showDesktop' ? '已发送显示桌面（Win+D）。' : '已发送多任务视图（Win+Tab）。');
  return true;
}

function captureRemoteScreenshot(call) {
  if (!call || current !== call || call.role !== 'controller' || call.fileOnly ||
      !video.videoWidth || !video.videoHeight || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
    notice('当前没有可截取的远程画面。');
    return false;
  }
  try {
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const filename = `uu-remote-${stamp}.png`;
    canvas.toBlob((blob) => {
      if (!blob) return;
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      notice(`已截取远端画面（${canvas.width}×${canvas.height}）：${filename}`);
    }, 'image/png');
    return true;
  } catch {
    notice('截取远端画面失败。');
    return false;
  }
}

function followLocalKey(call) {
  return call?.peer ? `uu:follow-local:${profile?.origin || ''}:${call.peer}` : '';
}

function isFollowLocalEnabled(call) {
  const key = followLocalKey(call);
  if (!key) return false;
  try { return localStorage.getItem(key) === '1'; } catch { return false; }
}

function setFollowLocalEnabled(call, enabled) {
  const key = followLocalKey(call);
  if (!key) return;
  try {
    if (enabled) localStorage.setItem(key, '1');
    else localStorage.removeItem(key);
  } catch {}
}

function applyAdaptiveScreenMode(call) {
  const catalog = call?.screenModes;
  if (!catalog?.modes?.length) return false;
  const dpr = window.devicePixelRatio || 1;
  const targetW = Math.round((window.screen?.width || window.innerWidth) * dpr);
  const targetH = Math.round((window.screen?.height || window.innerHeight) * dpr);
  const best = chooseAdaptiveScreenMode(catalog.modes, targetW, targetH);
  if (!best) return false;
  if (sameScreenMode(best, catalog.current)) {
    $('screen-mode-status').textContent = `当前分辨率 ${best.width}×${best.height} 已最贴合本机比例`;
    return true;
  }
  $('screen-mode-select').value = best.width + 'x' + best.height;
  requestScreenMode(call);
  return true;
}

function renderScreenModes(call) {
  if (current !== call || call.role !== 'controller') return;
  const catalog = call.screenModes;
  const visible = Boolean(remoteAppRoute(call) && catalog?.display === call.displayId && catalog?.modes.length);
  $('screen-mode-wrap').hidden = !visible;
  if (!visible) return;
  const select = $('screen-mode-select');
  const key = ({ width, height }) => width + 'x' + height;
  if (catalog !== call.renderedScreenModes) {
    call.renderedScreenModes = catalog;
    select.replaceChildren(...catalog.modes.map((mode) => new Option(
      mode.width + '×' + mode.height + (sameScreenMode(mode, catalog.current) ? '（当前）' :
        sameScreenMode(mode, catalog.original) ? '（原始）' : ''), key(mode))));
    select.value = key(catalog.current);
  }
  select.disabled = Boolean(call.screenModePending || call.displaySwitch || anyPreviewRequest(call));
  $('screen-mode-apply').disabled = select.disabled || !select.value || select.value === key(catalog.current);
  if ($('screen-mode-match')) $('screen-mode-match').disabled = select.disabled;
  if ($('screen-mode-follow-local')) {
    $('screen-mode-follow-local').checked = isFollowLocalEnabled(call);
    $('screen-mode-follow-local').disabled = select.disabled;
  }
}

function refreshScreenModes(call) {
  if (current !== call || call.role !== 'controller' || !call.permissions.includes('input')) return;
  if (!remoteAppRoute(call)) {
    call.screenModes = undefined;
    call.screenModeQueries = undefined;
    renderScreenModes(call);
    if (call.screenModePending) endUnconfirmedScreenMode(call);
    return;
  }
  if (!call.displayId || call.displaySwitch) {
    renderScreenModes(call);
    return;
  }
  const query = call.screenModeQueries;
  if (query?.display !== call.displayId || query.generation !== call.restartCount) {
    if (call.screenModes?.display !== call.displayId) call.screenModes = undefined;
    call.screenModeQueries = { display: call.displayId, generation: call.restartCount, attempts: 0, next: 0 };
  }
  const state = call.screenModeQueries;
  if (!call.screenModes && state.attempts < 5 && performance.now() >= state.next && sendData(call, { type: 'screen-mode-query' })) {
    state.attempts++;
    state.next = performance.now() + 1000;
  }
  renderScreenModes(call);
}

function endUnconfirmedScreenMode(call) {
  if (current !== call || !call.screenModePending || call.screenModeEnding) return;
  call.screenModeEnding = true;
  call.closeMessage = '未能确认主屏分辨率，已结束会话。';
  void api.close(call.id).catch(() => {});
}

function requestScreenMode(call) {
  if (current !== call || call?.role !== 'controller' || !remoteAppRoute(call) ||
      call.displaySwitch || anyPreviewRequest(call) || call.screenModePending || call.screenModes?.display !== call.displayId) return;
  const target = $('screen-mode-select').value;
  const mode = call.screenModes.modes.find(({ width, height }) => target === width + 'x' + height);
  if (!mode || sameScreenMode(mode, call.screenModes.current)) return;
  releaseInput();
  if (call.resetRemoteInput) return;
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const request = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').slice(0, 22);
  const pending = { display: call.displayId, generation: call.restartCount, request, mode };
  if (!sendData(call, { type: 'screen-mode-set', display: pending.display, request, ...mode })) return;
  call.screenModePending = pending;
  call.cursorOverlay?.sync();
  pending.timeout = setTimeout(() => endUnconfirmedScreenMode(call), 18_000);
  $('remote-display').disabled = true;
  $('screen-mode-status').textContent = '正在调整主屏分辨率';
  refreshViewingMode(call);
  renderScreenModes(call);
  refreshPreview(call);
  refreshRemoteAppButton(call);
  if (call.qualityControl) showQualityState(call);
}

function receiveScreenModeCatalog(call, event) {
  if (!remoteAppRoute(call)) return;
  const catalog = readScreenModeCatalog(event);
  if (!catalog || (catalog !== noScreenModes && catalog.display !== call.displayId)) return;
  call.screenModes = catalog === noScreenModes ? undefined : catalog;
  const pending = call.screenModePending;
  if (pending) pending.covered = pending.display === catalog.display && sameScreenMode(catalog.current, pending.mode);
  renderScreenModes(call);
  if (!pending && call.screenModes && isFollowLocalEnabled(call) && call.followLocalAppliedDisplay !== call.screenModes.display) {
    call.followLocalAppliedDisplay = call.screenModes.display;
    applyAdaptiveScreenMode(call);
  }
}

function receiveScreenModeResult(call, event) {
  const pending = call.screenModePending;
  if (!pending || pending.frame !== undefined || !remoteAppRoute(call) || pending.generation !== call.restartCount ||
      event.display !== pending.display || event.request !== pending.request || typeof event.ok !== 'boolean' ||
      (event.ok && !pending.covered)) return;
  const complete = (_time, frame) => {
    if (current !== call || call.screenModePending !== pending || call.screenModeEnding) return;
    if (event.ok && !captureMatchesScreenMode(frame.width, frame.height, pending.mode)) {
      pending.frame = video.requestVideoFrameCallback(complete);
      return;
    }
    clearTimeout(pending.timeout);
    releaseInput();
    call.screenModePending = undefined;
    call.cursorOverlay?.sync();
    $('remote-display').disabled = false;
    $('screen-mode-status').textContent = event.ok ? '主屏分辨率已调整' : '被控端未应用该分辨率';
    refreshViewingMode(call);
    if (!event.ok) call.renderedScreenModes = undefined;
    renderScreenModes(call);
    refreshPreview(call);
    refreshRemoteAppButton(call);
    if (call.qualityControl) showQualityState(call);
  };
  if (event.ok) pending.frame = video.requestVideoFrameCallback(complete);
  else complete();
}

const disableControllerH265 = (() => {
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');
    const debug = gl?.getExtension('WEBGL_debug_renderer_info');
    const renderer = debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : '';
    return typeof shouldDisableH265ForGpu === 'function' && shouldDisableH265ForGpu(String(renderer || ''));
  } catch {
    return false;
  }
})();

function preferHardwareVideoCodecs(transceiver, direction, { chroma444 = false, preferredProfiles = [] } = {}) {
  if (!transceiver || typeof transceiver.setCodecPreferences !== 'function') return;
  const source = direction === 'send' ? RTCRtpSender : RTCRtpReceiver;
  const codecs = source?.getCapabilities?.('video')?.codecs;
  if (!Array.isArray(codecs) || !codecs.length) return;
  const filtered = direction === 'recv' && disableControllerH265
    ? codecs.filter((c) => {
      const mime = (c.mimeType || '').toLowerCase();
      return mime !== 'video/h265' && mime !== 'video/hevc';
    })
    : codecs;
  const pool = filtered.some((c) => ['video/h264', 'video/vp9', 'video/av1', 'video/vp8'].includes((c.mimeType || '').toLowerCase()))
    ? filtered : codecs;
  const rank = (codec) => {
    const mime = (codec.mimeType || '').toLowerCase();
    const fmtp = (codec.sdpFmtpLine || '').toLowerCase();
    if (chroma444) {
      if (mime === 'video/vp9' && (fmtp.includes('profile-id=1') || fmtp.includes('profile-id=3'))) return 0;
      if (mime === 'video/av1' && (fmtp.includes('profile=1') || fmtp.includes('profile=2'))) return 1;
      if (mime === 'video/h264' && fmtp.includes('profile-level-id=f400')) return 2;
    }
    if (mime === 'video/h264') {
      const profile = preferredProfiles.findIndex(id => fmtp.includes('profile-level-id=' + id));
      if (profile >= 0 && fmtp.includes('packetization-mode=1')) return 8 + profile;
      if (fmtp.includes('packetization-mode=1') && fmtp.includes('profile-level-id=42e0')) return 10;
      if (fmtp.includes('packetization-mode=1') && fmtp.includes('profile-level-id=4200')) return 11;
      if (fmtp.includes('packetization-mode=1') && fmtp.includes('profile-level-id=4d00')) return 12;
      if (fmtp.includes('packetization-mode=1') && fmtp.includes('profile-level-id=6400')) return 13;
      if (fmtp.includes('packetization-mode=1')) return 14;
      return 15;
    }
    if (mime === 'video/av1') return 20;
    if (mime === 'video/vp9') return 30;
    if (mime === 'video/h265' || mime === 'video/hevc') return 35;
    if (mime === 'video/vp8') return 40;
    if (mime === 'video/rtx') return 45;
    return 50;
  };
  const ordered = [...pool].sort((a, b) => rank(a) - rank(b));
  try { transceiver.setCodecPreferences(ordered); } catch { /* Browser will fall back to default codec list. */ }
}

// Chromium can offer Baseline via OpenH264 even on machines with a hardware
// Main/High encoder. Retain Baseline for low loads and cache observed fallbacks.
const h264EncodingResults = new Map();

function preferredEncoderProfiles(quality) {
  if (!quality || quality.hdr || quality.chroma444 || (quality.height < 1440 && quality.fps <= 60)) return [];
  return ['6400', '4d00'].filter(id => h264EncodingResults.get(id) !== false)
    .sort((a, b) => Number(h264EncodingResults.has(b)) - Number(h264EncodingResults.has(a)));
}

function recordEncoderResult(stats, outbound) {
  if (!outbound?.framesEncoded || typeof outbound.powerEfficientEncoder !== 'boolean') return;
  const codec = stats.get(outbound.codecId);
  if (codec?.mimeType?.toLowerCase() !== 'video/h264') return;
  const profile = /profile-level-id=(6400|4d00)/i.exec(codec.sdpFmtpLine || '')?.[1].toLowerCase();
  if (!profile || h264EncodingResults.get(profile) === outbound.powerEfficientEncoder) return;
  h264EncodingResults.set(profile, outbound.powerEfficientEncoder);
  void api.observeEncoder(profile, outbound.powerEfficientEncoder).catch(() => {});
}

async function setHostEncoding(call, quality, track = call.videoSender?.track) {
  const automatic = usesAutoSdrQuality(quality);
  const sender = call.videoSender;
  const capture = call.nativeCapture?.track === track ? call.nativeCapture : undefined;
  const settings = capture?.size ?? track?.getSettings();
  const parameters = sender?.getParameters();
  const encoding = parameters?.encodings?.[0];
  if (!encoding || ((quality.width || quality.preset) && (!settings?.width || !settings?.height))) return false;
  let scaleResolutionDownBy = 1;
  if (quality.width) {
    scaleResolutionDownBy = Math.max(1, settings.width / quality.width, settings.height / quality.height);
  } else if (automatic && call.autoResolutionCeiling && settings?.width > 0 && settings?.height > 0) {
    const shortSide = Math.min(settings.width, settings.height);
    const longSide = Math.max(settings.width, settings.height);
    scaleResolutionDownBy = Math.max(1, shortSide / call.autoResolutionCeiling, longSide /
      qualityResolutions.get(call.autoResolutionCeiling));
  }
  const maxFramerate = quality.fps || defaultVideoFrameRate;
  const maxBitrate = quality.preset
    ? presetBitrateLimit(quality.preset, Math.round(settings.width / scaleResolutionDownBy),
      Math.round(settings.height / scaleResolutionDownBy), maxFramerate)
    : (quality.bitrateKbps || 12000) * 1000;
  if (!maxBitrate) return false;
  const hdrStandby = call.hdrMediaPresented === true;
  const limits = {
    scaleResolutionDownBy: hdrStandby && settings?.width && settings?.height
      ? Math.max(scaleResolutionDownBy, Math.min(settings.width, settings.height) / 540)
      : scaleResolutionDownBy,
    priority: 'high',
    networkPriority: 'high',
    maxFramerate: hdrStandby ? Math.min(maxFramerate, 15) : maxFramerate,
    maxBitrate: hdrStandby ? Math.min(maxBitrate, 1000000) : maxBitrate
  };
  const degradationPreference = quality.chroma444
    ? 'maintain-resolution'
    : (automatic || quality.height === 720 || (quality.bitrateKbps > 0 && quality.bitrateKbps <= 4000))
      ? 'maintain-framerate'
      : 'balanced';
  // Keep this SDR track available while the Android HDR receiver comes up or falls back.
  const contentHint = quality.chroma444 ? 'detail' : 'motion';
  if (track && track.contentHint !== contentHint) track.contentHint = contentHint;
  const transceiver = call.rtc.getTransceivers().find((t) => t.sender === sender);
  if (transceiver && quality.chroma444) preferHardwareVideoCodecs(transceiver, 'send', quality);
  if (parameters.degradationPreference !== degradationPreference ||
      Object.entries(limits).some(([key, value]) => encoding[key] !== value)) {
    Object.assign(encoding, limits);
    parameters.degradationPreference = degradationPreference;
    await sender.setParameters(parameters);
  }
  if (capture && current === call && call.nativeCapture === capture && sender.track === capture.track) {
    await api.setNativeCaptureFrameRate({ id: call.id, token: capture.token, fps: hdrStandby ? 30 : maxFramerate }).catch(() => false);
  }
  return true;
}

function usesAutoSdrQuality(quality) {
  return usesAutoQuality(quality?.hdr ? { ...quality, hdr: false } : quality);
}

function stopHostHdrMedia(call, notify = true) {
  if (call.pendingHdrStart) {
    clearTimeout(call.pendingHdrStart.timer);
    call.pendingHdrStart = undefined;
  }
  const request = call.hdrMediaRequest;
  if (!request) return;
  const early = call.hdrMediaStarting && !call.hostEstablishedConfirmed;
  call.hdrMediaStarting = false;
  call.pendingHdrEvent = undefined;
  call.hdrMediaRequest = undefined;
  call.nativeAvcSending = false;
  const wasPresented = call.hdrMediaPresented === true;
  call.hdrMediaPresented = false;
  call.hdrSourcePaused = false;
  void api.stopHdrMedia({ id: call.id, request }).catch(() => {});
  if (notify) {
    const event = { type: 'hdr-media-ended', request };
    if (early) call.pendingHdrEvent = event;
    else sendData(call, event);
  }
  if (wasPresented && current === call) void setHostEncoding(call, call.lastQuality || autoQuality).catch(() => {});
}

async function beginHostHdrMedia(call, event, startup = false) {
  const { request, maxHeight = 1080 } = event;
  const quality = call.lastQuality ?? autoQuality;
  const avc = event.avc === true && !startup && !quality.hdr && !quality.chroma444 &&
    (!quality.height || quality.height >= maxHeight);
  if (current !== call || (!startup && (!routeAllowed(call) || !call.establishedReported)) ||
      (startup && (call.restartCount !== 0 || call.usingRelay)) ||
      !call.permissions.includes('view') || (!avc && !call.lastQuality?.hdr) ||
      call.restartInProgress || call.hostSecureDesktop || call.hdrMediaRequest ||
      typeof request !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(request) ||
      ![720, 1080, 1440, 2160].includes(maxHeight)) return;
  // A screen change may request a new stream while the previous worker is shutting down.
  // Keep the rate limit, but do not lose the current request during the cooldown.
  const remaining = (call.nextHdrMediaRequest || 0) - performance.now();
  if (call.pendingHdrStart) {
    clearTimeout(call.pendingHdrStart.timer);
    call.pendingHdrStart = undefined;
  }
  if (remaining > 0) {
    const display = call.displayId;
    const generation = call.restartCount;
    const timer = setTimeout(() => {
      call.pendingHdrStart = undefined;
      if (current === call && call.displayId === display && call.restartCount === generation) {
        void beginHostHdrMedia(call, event, startup);
      }
    }, Math.ceil(remaining));
    call.pendingHdrStart = { request, timer };
    return;
  }
  call.nextHdrMediaRequest = performance.now() + 750;
  call.nativeAvcSending = !!avc;
  call.hdrMediaStarting = startup;
  call.pendingHdrEvent = undefined;
  call.hdrMediaRequest = request;
  const started = await api.startHdrMedia({ id: call.id, request, relay: call.usingRelay === true,
    quality, maxHeight, avc: !!avc, lan: call.hostPair === true })
    .catch(() => false);
  if (!started && call.hdrMediaRequest === request) stopHostHdrMedia(call);
}

function sendHostHdrEvent(call, event) {
  if (call.hdrMediaStarting && !call.hostEstablishedConfirmed) {
    call.pendingHdrEvent = event;
  } else if (!sendData(call, event)) stopHostHdrMedia(call);
}

async function applyAutomaticFrameBudget(call, track, outbound, packet, now) {
  if (!usesAutoSdrQuality(call.lastQuality) || call.hdrMediaPresented || call.qualityApplying || call.promotingNativeCapture ||
      call.restartInProgress || call.inputRestartPending || call.changingVirtualTopology ||
      now < (call.displayQualitySettlingUntil || 0) || !routeAllowed(call) || !outbound || !packet) {
    call.automaticSlowFrames = undefined;
    return;
  }
  const sample = automaticResolutionAfterSlowFrames(call.automaticSlowFrames, {
    captureFps: packet.captureFps, encodeFps: packet.encodeFps,
    width: outbound.frameWidth, height: outbound.frameHeight, streamId: track.id + ':' + outbound.id
  }, now);
  call.automaticSlowFrames = sample;
  if (!sample?.ceiling || (call.autoResolutionCeiling && call.autoResolutionCeiling <= sample.ceiling)) return;
  const previous = call.autoResolutionCeiling;
  call.autoResolutionCeiling = sample.ceiling;
  call.automaticSlowFrames = undefined;
  call.qualityApplying = true;
  try {
    if (!await setHostEncoding(call, autoQuality)) call.autoResolutionCeiling = previous;
  } catch {
    call.autoResolutionCeiling = previous;
  } finally {
    call.qualityApplying = false;
  }
}

async function configureStartupQuality(call, quality) {
  if (quality && await setHostEncoding(call, quality).catch(() => false)) {
    call.lastQuality = quality;
  } else {
    call.lastQuality = undefined;
    await setHostEncoding(call, autoQuality).catch(() => {});
  }
}

async function activeOutboundVideoCodec(call) {
  try {
    const stats = await call.rtc.getStats();
    let outbound;
    for (const report of stats.values()) {
      if (report.type === 'outbound-rtp' && report.kind === 'video' &&
          (!call.videoSender?.track || report.mediaSourceId || report.codecId)) {
        if (!outbound || (report.bytesSent || 0) > (outbound.bytesSent || 0)) outbound = report;
      }
    }
    return outbound?.codecId ? stats.get(outbound.codecId) ?? null : null;
  } catch {
    return null;
  }
}

async function applyHostQuality(call, event) {
  const quality = verifiedQuality(event);
  const request = event.request;
  const now = performance.now();
  if (!quality || !call.permissions.includes('view') ||
      (request !== undefined && (typeof request !== 'string' || request.length !== 22 || !qualityId.test(request)))) return;
  if (call.startingCapture) {
    // A controller may restore its saved quality as soon as the data channel opens.
    call.startupQualityRequest = event;
    return;
  }
  if (call.privacyChanging) {
    call.privacyQuality = event;
    return;
  }
  if (call.qualityApplying || call.switchingDisplay || call.promotingNativeCapture ||
      call.inputRestartPending || call.restartInProgress || now - (call.qualityAppliedAt ?? -Infinity) < 500) {
    if (request !== undefined) sendData(call, { type: 'quality-result', ...quality, ok: false, request });
    return;
  }
  const generation = call.restartCount;
  call.qualityApplying = true;
  call.qualityAppliedAt = now;
  let ok = false;
  let colorFeedback = {};
  try {
    ok = await setHostEncoding(call, quality);
    if (ok) {
      const previous = call.lastQuality ?? autoQuality;
      call.lastQuality = quality;
      if (!previous || qualityKey(previous) !== qualityKey(quality)) {
        const hdrRequest = call.hdrMediaRequest;
        const maxHeight = event.maxHeight ?? (quality.hdr ? undefined : avcHeightLimit(quality));
        const reused = !!quality.hdr === !!previous.hdr && hdrRequest && (call.hdrMediaPresented || call.hdrSourcePaused) &&
          await api.updateHdrMedia({ id: call.id, request: hdrRequest, quality, maxHeight }).catch(() => false);
        if (!reused && call.hdrMediaRequest === hdrRequest) stopHostHdrMedia(call);
        if (reused && call.hdrMediaRequest === hdrRequest) colorFeedback.hdrRequest = hdrRequest;
      }
      if (quality.chroma444 || quality.hdr) {
        const codecInfo = await activeOutboundVideoCodec(call);
        const dc = call.nativeCapture?.displayColor;
        Object.assign(colorFeedback, inspectColorNegotiation(quality, codecInfo, {
          captureHdr: false,
          ...(dc ? { hdrDisplay: dc.hdrDisplay, bitsPerColor: dc.bitsPerColor } : {})
        }));
      }
    }
  } catch {
    // Prior sender constraints remain active if WebRTC refuses the update.
  } finally {
    call.qualityApplying = false;
    if (call.restartCount === generation && !call.inputRestartPending && !call.restartInProgress) {
      sendData(call, { type: 'quality-result', ...quality, ...colorFeedback, ok, request });
    }
    if (call.startupNativeTrack) syncHostCursor(call);
  }
}

function stopNativeViewer(call, notify = true) {
  const viewer = call.nativeViewer;
  if (!viewer) return;
  call.nativeViewer = undefined;
  clearTimeout(viewer.deadline);
  clearInterval(viewer.monitor);
  if (viewer.track && call.media?.getVideoTracks().includes(viewer.track)) {
    call.media.removeTrack(viewer.track);
    if (viewer.original?.readyState === 'live') call.media.addTrack(viewer.original);
    if (current === call && routeAllowed(call)) playRemote(call);
  }
  viewer.peer?.close();
  if (notify) sendData(call, { type: 'hdr-media-stop', request: viewer.request });
}

function avcHeightLimit(quality) {
  return Math.min(quality.height || 2160, quality.fps > 60 ? 1440 : 2160);
}

function requestNativeViewer(call, quality, keepRequest) {
  if (call.nativeViewer?.request && call.nativeViewer.request === keepRequest) return;
  stopNativeViewer(call);
  quality ??= autoQuality;
  if (quality.hdr || quality.chroma444 || !controllerQualityReady(call) ||
      call.remoteSecureDesktop || !call.nativeAvcSupported ||
      typeof MediaStreamTrackProcessor !== 'function') return;
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const request = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').slice(0, 22);
  if (!sendData(call, { type: 'hdr-media-start', request, maxHeight: avcHeightLimit(quality), avc: true })) return;
  call.nativeViewer = { request, deadline: setTimeout(() => stopNativeViewer(call), 12000) };
}

async function receiveNativeOffer(call, event) {
  const viewer = call.nativeViewer;
  const relay = !!call.usingRelay;
  if (!viewer || viewer.peer || viewer.request !== event.request || event.relay !== relay ||
      !controllerQualityReady(call) || (relay && !call.videoRelay) || typeof event.sdp !== 'string' || event.sdp.length > 96000) return;
  const live = () => call.nativeViewer === viewer && controllerQualityReady(call) &&
    !call.remoteSecureDesktop && !!call.usingRelay === relay;
  const fail = () => { if (call.nativeViewer === viewer) stopNativeViewer(call); };
  const candidateAllowed = line => / udp /i.test(line) && / typ relay/i.test(line) === relay;
  const lines = event.sdp.split(/\r?\n/);
  if (lines.filter(line => line.startsWith('m=')).length !== 1 ||
      !lines.some(line => line.startsWith('m=video ')) ||
      !lines.some(line => /^a=rtpmap:\d+ H264\/90000$/i.test(line)) ||
      lines.some(line => /^a=candidate:/i.test(line) && !candidateAllowed(line))) return fail();
  try {
    const configuration = iceConfiguration();
    if (relay) Object.assign(configuration, { iceServers: [call.videoRelay], iceTransportPolicy: 'relay' });
    const peer = viewer.peer = new RTCPeerConnection(configuration);
    const direct = async () => {
      const stats = await peer.getStats();
      const pair = selectedIcePair(stats, true);
      const inbound = [...stats.values()].find(item => item.type === 'inbound-rtp' && item.kind === 'video');
      if (inbound?.framesDecoded !== viewer.decoded || !viewer.lastFrameAt) {
        viewer.decoded = inbound?.framesDecoded;
        viewer.lastFrameAt = performance.now();
      }
      if (performance.now() - viewer.lastFrameAt > 4500) return false;
      if (pair?.state !== 'succeeded') return false;
      const candidates = [stats.get(pair.localCandidateId), stats.get(pair.remoteCandidateId)];
      return relay ? candidates.every(item => item?.protocol === 'udp' && item.candidateType === 'relay')
        : isDirectUdpPair(...candidates);
    };
    peer.onconnectionstatechange = () => {
      if (['disconnected', 'failed', 'closed'].includes(peer.connectionState)) fail();
    };
    peer.ontrack = async ({ track }) => {
      if (!live() || track.kind !== 'video' || viewer.track) return fail();
      viewer.track = track;
      track.onended = fail;
      try {
        const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
        const { value } = await reader.read();
        reader.releaseLock();
        if (!value) return fail();
        value.close();
        if (!await direct() || !live()) return fail();
        const original = call.media?.getVideoTracks()[0];
        if (!original) return fail();
        viewer.original = original;
        call.media.removeTrack(original);
        call.media.addTrack(track);
        playRemote(call);
        if (!sendData(call, { type: 'hdr-media-presented', request: viewer.request })) return fail();
        clearTimeout(viewer.deadline);
        viewer.monitor = setInterval(() => {
          if (!live()) return fail();
          direct().then(ok => { if (!ok) fail(); }).catch(fail);
        }, 1000);
      } catch { fail(); }
    };
    await peer.setRemoteDescription({ type: 'offer', sdp: event.sdp });
    const answer = await peer.createAnswer();
    if (!live() || !/^m=video (?!0 )/m.test(answer.sdp)) return fail();
    const gathered = new Promise(resolve => {
      peer.onicecandidate = ({ candidate }) => {
        if (!candidate || candidate.type === (relay ? 'relay' : 'srflx')) resolve();
        else if (call.hostPair && candidate.type === 'host' && candidate.protocol === 'udp') setTimeout(resolve, 100);
      };
      setTimeout(resolve, 2000);
    });
    await peer.setLocalDescription(answer);
    await gathered;
    if (!live()) return fail();
    const sdp = peer.localDescription.sdp.split('\r\n')
      .filter(line => !line.startsWith('a=candidate:') || candidateAllowed(line)).join('\r\n');
    if (!sdp.includes('a=candidate:') || !sendData(call, { type: 'hdr-media-answer', request: viewer.request, sdp })) fail();
  } catch { fail(); }
}

function controllerQualityReady(call) {
  return current === call && call.qualityControl && call.initialAnswer && call.permissions.includes('view') &&
    routeAllowed(call) && call.verifiedRouteGeneration === call.restartCount && !call.restartInProgress &&
    call.rtc.connectionState === 'connected' && isMotionControl(call.channel);
}

function showQualitySelection(call, { height, fps, bitrateKbps, preset, chroma444 = false, hdr = false }, preference) {
  const state = call.qualityControl;
  state.customMode = bitrateKbps > 0;
  state.customBitrateKbps = preference?.lastCustomBitrateKbps ?? (bitrateKbps || initialCustomBitrateKbps);
  $('quality-preset').value = state.supportsPresets ? (preset ?? preference?.lastPreset ?? 'auto') : 'auto';
  $('quality-resolution').value = String(height);
  $('quality-fps').value = String(fps);
  $('quality-chroma444').checked = chroma444 === true;
  $('quality-hdr').checked = hdr === true;
  paintQualityMode(state);
}

function paintQualityMode(state) {
  const customAvailable = Boolean(state.maxCustomBitrateKbps);
  const custom = state.customMode && customAvailable;
  $('quality-use-preset').setAttribute('aria-pressed', String(!custom));
  $('quality-use-custom').setAttribute('aria-pressed', String(custom));
  $('quality-modes').hidden = !customAvailable;
  $('quality-use-custom').hidden = !customAvailable;
  $('quality-preset-controls').hidden = custom || !state.supportsPresets;
  $('quality-custom-controls').hidden = !custom;
  if (customAvailable) {
    const cap = state.maxCustomBitrateKbps;
    const kbps = Math.min(state.customBitrateKbps, cap);
    $('quality-bitrate').max = String(customBitrateProgress(cap));
    $('quality-bitrate').value = String(customBitrateProgress(kbps));
    showCustomBitrate(kbps);
  }
}

function showCustomBitrate(kbps) {
  const label = `${kbps / 1000} Mbps`;
  $('quality-bitrate-value').value = label;
  $('quality-bitrate').setAttribute('aria-valuetext', label);
}

function setQualityControlsDisabled(state, disabled) {
  $('quality-form').querySelector('button[type=submit]').disabled = disabled;
  $('quality-use-custom').disabled = disabled || !state.maxCustomBitrateKbps;
  $('quality-preset').disabled = disabled || !state.supportsPresets;
  $('quality-bitrate').disabled = disabled || !state.maxCustomBitrateKbps;
  for (const id of ['quality-use-preset', 'quality-resolution', 'quality-fps', 'quality-chroma444', 'quality-hdr', 'quality-reset']) {
    $(id).disabled = disabled;
  }
}

function showQualityState(call, message) {
  if (current !== call) return;
  const state = call.qualityControl;
  const disabled = !controllerQualityReady(call) || Boolean(state.requests.pending() || state.saving || call.displaySwitch || call.screenModePending);
  setQualityControlsDisabled(state, disabled);
  if (message !== undefined) $('quality-result').textContent = message;
}

function pauseControllerQuality(call) {
  const state = call.qualityControl;
  if (!state || !state.ready) return;
  state.ready = false;
  const interrupted = state.requests.cancel();
  clearTimeout(state.timeout);
  showQualityState(call, interrupted ? '连接中断，未收到画质确认' : '');
}

function refreshControllerQuality(call) {
  const state = call.qualityControl;
  if (!state) return;
  if (!controllerQualityReady(call)) {
    pauseControllerQuality(call);
    return;
  }
  const now = performance.now();
  const restore = controllerQualityForHost(state.saved, state.supportsPresets, state.maxCustomBitrateKbps);
  if (!state.ready) {
    state.ready = true;
    state.restoreAttempts = 0;
    state.restoreAt = now + 350;
    state.restored = usesAutoQuality(restore) || (call.restartCount === 0 && !restore.chroma444 && !restore.hdr &&
      Boolean(confirmedStartupQuality(restore, state.startupApplied)));
    state.manualOverride = false;
    if (state.restored && call.nativeAvcSupported) requestNativeViewer(call, restore);
    showQualityState(call, usesAutoQuality(state.saved) ? '' : state.restored ? '已恢复记住的画质上限' : '等待恢复已记住的画质');
  }
  if (!usesAutoQuality(state.saved) && !state.restored && !state.manualOverride &&
      state.restoreAttempts < 2 && now >= state.restoreAt &&
      requestControllerQuality(call, restore, false)) {
    state.restoreAttempts++;
  }
}

function requestControllerQuality(call, quality, manual) {
  const state = call?.qualityControl;
  if (!state || !controllerQualityReady(call) || state.requests.pending() || state.saving || call.displaySwitch || call.screenModePending) return false;
  const now = performance.now();
  if (now - (state.lastSent ?? -Infinity) < 550) {
    if (manual) showQualityState(call, '请稍后再应用画质');
    return false;
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const request = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').slice(0, 22);
  if (!state.requests.begin(quality, request, manual, now, (message) => sendData(call, message))) {
    if (manual) showQualityState(call, '画质请求未发送，请稍后重试');
    return false;
  }
  state.lastSent = now;
  if (manual) state.manualOverride = true;
  showQualityState(call, manual ? '等待被控端响应' : '正在恢复已记住的画质');
  state.timeout = setTimeout(() => {
    if (current !== call || !state.requests.cancel()) return;
    state.restoreAt = performance.now() + 550;
    showQualityState(call, '被控端未确认画质');
  }, call.privacyRequest ? 35_000 : qualityAckTimeoutMillis);
  return true;
}

function submitQualityForm(call) {
  const state = call?.qualityControl;
  if (!state) return false;
  const height = Number($('quality-resolution').value);
  const lastPreset = $('quality-preset').value;
  const bitrateKbps = state.customMode ? Math.min(state.customBitrateKbps, state.maxCustomBitrateKbps) : 0;
  const quality = {
    width: qualityResolutions.get(height), height, fps: Number($('quality-fps').value), bitrateKbps,
    chroma444: $('quality-chroma444').checked, hdr: $('quality-hdr').checked,
    lastPreset, lastCustomBitrateKbps: bitrateKbps || state.customBitrateKbps,
    ...(!state.customMode && lastPreset !== 'auto' ? { preset: lastPreset } : {})
  };
  return requestControllerQuality(call, quality, true);
}

function switchQualityMode(custom) {
  const call = current;
  const state = call?.qualityControl;
  if (!state || state.customMode === custom || (custom && !state.maxCustomBitrateKbps)) return;
  const before = state.customMode;
  state.customMode = custom;
  if (!submitQualityForm(call)) state.customMode = before;
  paintQualityMode(state);
}

async function receiveControllerQuality(call, event) {
  if (!controllerQualityReady(call)) return;
  const state = call.qualityControl;
  const completed = state.requests.accept(event, performance.now());
  if (!completed) return;
  clearTimeout(state.timeout);
  if (!completed.ok) {
    state.restoreAt = performance.now() + 550;
    showQualityState(call, '被控端未应用这组设置');
    return;
  }
  requestNativeViewer(call, completed.quality, event.hdrRequest);
  const colorNote = formatColorFeedback(completed);
  if (!completed.manual) {
    state.restored = true;
    showQualitySelection(call, completed.quality, state.saved);
    showQualityState(call, colorNote ? `已恢复记住的画质上限（${colorNote}）` : '已恢复记住的画质上限');
    return;
  }
  state.saving = true;
  showQualityState(call, '正在保存画质');
  const automatic = usesAutoQuality(completed.quality);
  let saved = false;
  const preference = completed.preference ?? completed.quality;
  try { saved = await api.sessionVideoQuality({ id: call.id, quality: preference }) === true; }
  catch { /* A disk error or an ended session must leave the previous preference intact. */ }
  state.saving = false;
  if (saved) state.saved = preference;
  const baseMessage = saved ? (automatic ? '已恢复自动画质' : '画质上限已应用，下次连接沿用') : '画质上限已应用，本次未保存';
  showQualityState(call, colorNote ? `${baseMessage} · ${colorNote}` : baseMessage);
}

function acceptInputRate(call, count = 1) {
  const now = performance.now();
  const times = call.inputEventTimes;
  while (times.length && times[0] < now - 1000) times.shift();
  if (times.length + count > 250) {
    call.inputFailed = true;
    void api.close(call.id).catch(() => {});
    notice('输入频率超过限制，已断开。');
    return false;
  }
  for (let index = 0; index < count; index++) times.push(now);
  return true;
}

function inputRouteReady(call) {
  return current === call && canControl(call) && !call.inputFailed && isMotionControl(call.channel) &&
    call.rtc.connectionState === 'connected' && !call.inputRestartPending && !call.switchingDisplay &&
    !call.privacyChanging && routeAllowed(call);
}

function suspendHostMotion(call, release = false) {
  if (call.motionInput) {
    call.inputGeneration++;
    call.pendingHostHover = undefined;
  }
  call.motionInput?.suspend(release);
}

function queueTrackpadInput(call, operation, receiveDuringRecovery = false) {
  call.pendingHostHover = undefined;
  const generation = call.inputGeneration;
  call.inputQueue = call.inputQueue.then(async () => {
    if (current !== call || call.inputFailed) return;
    const allowed = call.inputGeneration === generation && inputRouteReady(call);
    if (allowed || receiveDuringRecovery) await operation(allowed);
  }).catch(() => failHostInput(call));
  return call.inputQueue;
}

function submitHostInput(call, event) {
  const generation = call.inputGeneration;
  // The main process writes commands synchronously to the same native input pipe.
  // Keep admitting ordered events while the IPC response travels back.
  void api.input(call.id, event).then((accepted) => {
    if (accepted === false && current === call && call.inputGeneration === generation &&
        ['button', 'relbutton'].includes(event.type) && event.down === true &&
        performance.now() - (call.lastRejectedClick ?? -Infinity) >= 5000) {
      call.lastRejectedClick = performance.now();
      notice('本次点击未提交，请检查被控端输入授权和连接状态。');
    }
  }).catch(() => {
    if (call.inputGeneration === generation) failHostInput(call);
  });
}

function queueHostHover(call, channel, packet) {
  if (!packet || !Number.isInteger(packet.epoch) || packet.epoch < 1 || packet.epoch > MOTION_COUNTER_MAX ||
      !Number.isInteger(packet.seq) || packet.seq < 1 || packet.seq > MOTION_COUNTER_MAX ||
      !Number.isFinite(packet.x) || !Number.isFinite(packet.y) ||
      packet.x < 0 || packet.x > 1 || packet.y < 0 || packet.y > 1) return;
  const pending = call.pendingHostHover;
  if (pending?.channel === channel) {
    if (packet.epoch === pending.packet.epoch && packet.seq > pending.packet.seq) pending.packet = packet;
    return;
  }
  const next = { channel, packet };
  void queueTrackpadInput(call, (allowed) => {
    if (call.pendingHostHover === next) call.pendingHostHover = undefined;
    if (!allowed || call.trackpadNeedsRelease || channel.readyState !== 'open') return;
    const event = call.motionInput.move(next.packet);
    if (event) submitHostInput(call, event);
  }, true);
  // A following ordered input or trackpad packet seals this slot before creating a new one.
  call.pendingHostHover = next;
}

function failHostInput(call) {
  if (call !== current || call.inputFailed) return;
  call.inputFailed = true;
  call.closeMessage = '无法按顺序提交远程输入，已断开控制。';
  void api.close(call.id).catch(() => {});
}

async function receiveTrackpad(call, event, commit) {
  if (commit) {
    const state = call.motionInput.trackpadCommitState(event);
    if (state === 'duplicate') return;
    if (state === 'stale') {
      // A late completion from the preceding ICE/display interval cannot arm a click.
      call.trackpadNeedsRelease = true;
      return;
    }
  }
  if (call.trackpadNeedsRelease) return;
  const range = call.motionInput.trackpadRange(event, commit);
  if (!range) {
    if (commit) failHostInput(call);
    return;
  }
  const generation = call.inputGeneration;
  if (range.moves.length && (!acceptInputRate(call, range.moves.length) ||
      !await api.inputTrackpad(call.id, call.displayId, range.moves))) {
    if (call.inputGeneration === generation) failHostInput(call);
    return;
  }
  if (call.inputGeneration !== generation || !inputRouteReady(call) || !call.motionInput.admitTrackpad(range)) return;
  if (!commit) sendData(call, { type: 'trackpad-ready', epoch: range.epoch, seq: range.seq });
}

function receiveReliableInput(call, event, dataLength, channel) {
  if (!isMotionControl(channel)) {
    if (!['trackpad-begin', 'trackpad-commit', 'motion-fence'].includes(event.type) && !call.inputFailed) {
      if (!call.switchingDisplay || event.type === 'release') return api.input(call.id, event);
    }
    return;
  }
  const duringDisplaySwitch = call.switchingDisplay;
  return queueTrackpadInput(call, async (allowed) => {
    if (!allowed || duringDisplaySwitch) {
      if (event.type === 'trackpad-begin' && dataLength <= 80) call.motionInput.skipTrackpadBegin(event.epoch);
      if (event.type === 'trackpad-commit') call.trackpadNeedsRelease = true;
      if (event.type === 'motion-fence' && dataLength <= 80) call.motionInput.skipHoverFence(event.epoch);
      if (event.type === 'release') {
        call.trackpadNeedsRelease = false;
        call.motionInput.suspend(true);
        if (routeAllowed(call)) await api.input(call.id, event);
      }
      return;
    }
    switch (event.type) {
      case 'motion-fence':
        if (dataLength <= 80 && !call.trackpadNeedsRelease && call.motionInput.fence(event.epoch)) {
          sendData(call, { type: 'motion-ready', epoch: event.epoch });
        } else if (dataLength <= 80) call.motionInput.skipHoverFence(event.epoch);
        break;
      case 'trackpad-begin':
        if (call.trackpadNeedsRelease) {
          // Only a new ordered gesture can recover a discarded commit. Never replay its click.
          if (dataLength > 80 || !call.motionInput.canResumeTrackpad(event.epoch)) break;
          const generation = call.inputGeneration;
          if (!await api.input(call.id, { type: 'release' }) ||
              generation !== call.inputGeneration || !inputRouteReady(call) || call.channel !== channel) {
            call.motionInput.skipTrackpadBegin(event.epoch);
            break;
          }
          call.motionInput.suspend(true);
          call.trackpadNeedsRelease = false;
        }
        if (dataLength > 80 || !call.motionInput.beginTrackpad(event.epoch)) {
          failHostInput(call);
          break;
        }
        sendData(call, { type: 'trackpad-ready', epoch: event.epoch, seq: 0 });
        break;
      case 'trackpad-commit':
        if (dataLength > 420) failHostInput(call);
        else await receiveTrackpad(call, event, true);
        break;
      default:
        if (event.type === 'release') call.trackpadNeedsRelease = false;
        if (call.trackpadNeedsRelease && isMotionBarrier(event.type) &&
            !(['button', 'relbutton'].includes(event.type) && event.down === false)) break;
        call.motionInput.reliable(event);
        submitHostInput(call, event);
    }
  }, true);
}

function adoptMotionChannel(call, channel) {
  if (!call.motionInput || call.motionChannel || !isMotionChannel(channel)) {
    channel.close();
    return;
  }
  call.motionChannel = channel;
  channel.onmessage = run(async ({ data }) => {
    if (!inputRouteReady(call) || channel.readyState !== 'open' ||
        typeof data !== 'string' || data.length > 420 || !acceptInputRate(call)) return;
    let packet;
    try { packet = JSON.parse(data); } catch { return; }
    if (packet?.type === 'trackpad') {
      await queueTrackpadInput(call, () => {
        if (channel.readyState === 'open') return receiveTrackpad(call, packet, false);
      });
    } else if (data.length <= 200) {
      queueHostHover(call, channel, packet);
    }
  });
  // Reliable completion still closes an in-progress trackpad prefix if the unordered channel is lost.
  channel.onclose = () => call.motionInput.suspendHover();
}

function getVirtualDisplayUi() {
  virtualDisplayUi ??= makeVirtualDisplayUi({
    api,
    getSession: () => current,
    sendCommand: (packet) => Boolean(current && !current.fileOnly && canControl(current) && sendData(current, packet)),
    onError: errorMessage,
    onNotice: notice
  });
  return virtualDisplayUi;
}

function getTcpMappingUi() {
  tcpMappingUi ??= makeTcpMappingUi({ api, getSession: () => current, onError: errorMessage, onNotice: notice });
  return tcpMappingUi;
}

function getDiskMountUi() {
  diskMountUi ??= makeDiskMountUi({ api, getSession: () => current, onError: errorMessage, onNotice: notice });
  return diskMountUi;
}

function diskMountRouteReady(call) {
  return Boolean(call && current === call && !call.fileOnly && call.establishedReported && routeAllowed(call) &&
    call.verifiedRouteGeneration === call.restartCount && call.rtc.connectionState === 'connected' &&
    !call.restartInProgress && !call.inputRestartPending && canControl(call) && call.permissions.includes('files') &&
    call.diskMountChannel?.readyState === 'open');
}

function syncDiskMountSession(call, forceClose = false) {
  if (!call || call.fileOnly) return;
  const live = !forceClose && diskMountRouteReady(call);
  if (call.role === 'controller' && current === call) {
    $('session-disk-mount').hidden = !live;
    if (!live) diskMountUi?.closeAll();
  }
  if (!call.diskMount && !live) return;
  if (!call.diskMount) {
    const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
    call.diskMount = { token, sequence: 0, live: false };
  }
  const state = call.diskMount;
  if (!live && !state.live) return;
  state.live = live;
  state.sequence++;
  clearInterval(state.leaseTimer);
  state.leaseTimer = undefined;
  void api.diskMountSession({ id: call.id, token: state.token, live, sequence: state.sequence }).catch(() => {});
  if (live) {
    state.leaseTimer = setInterval(() => {
      if (current !== call || !diskMountRouteReady(call)) {
        syncDiskMountSession(call, true);
        return;
      }
      state.sequence++;
      void api.diskMountSession({ id: call.id, token: state.token, live: true, sequence: state.sequence }).catch(() => {});
    }, 1500);
  }
}

function tcpMapRouteReady(call) {
  const permitted = call?.tcpOnly ? call.permissions.includes('tcp') : canControl(call);
  return Boolean(call && current === call && !call.fileOnly && call.establishedReported && routeAllowed(call) &&
    call.verifiedRouteGeneration === call.restartCount && call.rtc.connectionState === 'connected' &&
    !call.restartInProgress && !call.inputRestartPending && permitted &&
    call.tcpMapChannel?.readyState === 'open');
}

function syncTcpMapSession(call, forceClose = false) {
  if (!call || call.fileOnly) return;
  const live = !forceClose && tcpMapRouteReady(call);
  if (call.role === 'controller' && current === call) {
    $('session-tcp-mappings').hidden = !live;
    if (!live) tcpMappingUi?.closeAll();
    else if (call.tcpOnly && !call.tcpDialogAutoOpened) {
      call.tcpDialogAutoOpened = true;
      getTcpMappingUi().openSession();
    }
  }
  if (!call.tcpMap && !live) return;
  if (!call.tcpMap) {
    const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
    call.tcpMap = { token, sequence: 0, live: false };
  }
  const state = call.tcpMap;
  if (!live && !state.live) return;
  state.live = live;
  state.sequence++;
  clearInterval(state.leaseTimer);
  state.leaseTimer = undefined;
  void api.tcpMapSession({ id: call.id, token: state.token, live, sequence: state.sequence }).catch(() => {});
  if (live) {
    state.leaseTimer = setInterval(() => {
      if (current !== call || !tcpMapRouteReady(call)) {
        syncTcpMapSession(call, true);
        return;
      }
      state.sequence++;
      void api.tcpMapSession({ id: call.id, token: state.token, live: true, sequence: state.sequence }).catch(() => {});
    }, 1500);
  }
}

function syncGamepadSession(call, forceClose = false) {
  if (!call || call.fileOnly || call.role !== 'host') return;
  const live = !forceClose && current === call && call.establishedReported && routeAllowed(call) &&
    call.verifiedRouteGeneration === call.restartCount && call.rtc.connectionState === 'connected' &&
    !call.restartInProgress && !call.inputRestartPending && canControl(call) &&
    call.gamepadChannel?.readyState === 'open' && profile?.virtualGamepadAllowed === true;
  if (!call.gamepadState && !live) return;
  call.gamepadState ??= { live: false, leaseTimer: undefined };
  if (!live && !call.gamepadState.live) return;
  call.gamepadState.live = live;
  clearInterval(call.gamepadState.leaseTimer);
  call.gamepadState.leaseTimer = undefined;
  void api.gamepadSession({ id: call.id, live }).catch(() => {});
  if (live) {
    call.gamepadState.leaseTimer = setInterval(() => {
      if (current !== call || !canControl(call) || call.gamepadChannel?.readyState !== 'open') {
        syncGamepadSession(call, true);
        return;
      }
      void api.gamepadSession({ id: call.id, live: true }).catch(() => {});
    }, 1500);
  }
}

function viewerCursorControl(call) {
  return current === call && call.role === 'controller' && call.cursorOverlay && call.permissions.includes('view') &&
    isMotionControl(call.channel);
}

function adoptViewerCursorChannel(call, channel) {
  if (!call.cursorOverlay || call.viewerCursorChannel || channel.ordered || channel.maxRetransmits !== 0 ||
      channel.maxPacketLifeTime !== null || channel.protocol !== '') {
    channel.close();
    return;
  }
  call.viewerCursorChannel = channel;
  channel.onopen = () => call.cursorOverlay?.sync();
  channel.onmessage = ({ data }) => {
    if (!viewerCursorControl(call) || channel.readyState !== 'open' || typeof data !== 'string' || data.length > 280) return;
    try { call.cursorOverlay.position(JSON.parse(data)); } catch { /* Ignore malformed cursor samples. */ }
  };
  channel.onclose = () => call.cursorOverlay?.reset();
  if (channel.readyState === 'open') channel.onopen();
}

function adoptChannel(call, channel) {
  if (channel.label === 'cursor-v1' && call.role === 'controller') return adoptViewerCursorChannel(call, channel);
  if (channel.label === 'gamepad-v1') {
    if (call.fileOnly || call.role !== 'host' || call.gamepadChannel || channel.ordered ||
        channel.maxRetransmits !== 0 || channel.protocol !== '' || !call.permissions.includes('input')) {
      channel.close();
      return;
    }
    call.gamepadChannel = channel;
    channel.binaryType = 'arraybuffer';
    channel.onopen = () => syncGamepadSession(call);
    channel.onclose = () => syncGamepadSession(call, true);
    channel.onmessage = ({ data }) => {
      if (current !== call || !call.gamepadState?.live || !canControl(call) || !routeAllowed(call)) return;
      let bytes = null;
      if (data instanceof ArrayBuffer && data.byteLength === 18) bytes = new Uint8Array(data);
      else if (ArrayBuffer.isView(data) && data.byteLength === 18) bytes = new Uint8Array(data.buffer, data.byteOffset, 18);
      if (bytes) void api.gamepadFrame({ id: call.id, frame: bytes }).catch(() => {});
    };
    if (channel.readyState === 'open') syncGamepadSession(call);
    return;
  }
  if (channel.label === 'disk-mount-v1') {
    if (call.fileOnly || call.diskMountChannel || !channel.ordered || channel.protocol !== '' ||
        channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null ||
        (call.role === 'host' && (!call.permissions.includes('input') || !call.permissions.includes('files')))) {
      channel.close();
      return;
    }
    call.diskMountChannel = channel;
    channel.onopen = () => syncDiskMountSession(call);
    channel.onclose = () => syncDiskMountSession(call, true);
    channel.onmessage = ({ data }) => {
      if (typeof data !== 'string' || data.length > 128 * 1024 || !call.diskMount?.live || current !== call) return;
      void api.diskMountReceive({ id: call.id, token: call.diskMount.token, packet: data }).catch(() => {});
    };
    if (channel.readyState === 'open') syncDiskMountSession(call);
    return;
  }
  if (channel.label === 'tcp-map-v1') {
    const hostPermitted = call.tcpOnly ? call.permissions.includes('tcp') : call.permissions.includes('input');
    if (call.fileOnly || call.tcpMapChannel || !channel.ordered || channel.protocol !== '' ||
        channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null ||
        (call.role === 'host' && !hostPermitted)) {
      channel.close();
      return;
    }
    call.tcpMapChannel = channel;
    channel.onopen = () => {
      if (call.tcpOnly) reportEstablished(call);
      syncTcpMapSession(call);
    };
    channel.onclose = () => {
      syncTcpMapSession(call, true);
      if (call.tcpOnly && calls.has(call.id) && isActiveCall(call)) {
        call.closeMessage = '端口映射通道已关闭，请重新连接。';
        if (!call.establishedReported) call.directFailureReason = call.closeMessage;
        void api.close(call.id).catch(() => {});
      }
    };
    channel.onmessage = ({ data }) => {
      if (typeof data !== 'string' || data.length > 17 * 1024 || !call.tcpMap?.live || current !== call) return;
      void api.tcpMapReceive({ id: call.id, token: call.tcpMap.token, packet: data }).catch(() => {});
    };
    if (channel.readyState === 'open') {
      if (call.tcpOnly) reportEstablished(call);
      syncTcpMapSession(call);
    }
    return;
  }
  if (channel.label === 'share-audio-v1') return adoptAndroidShareAudio(call, channel, {
    allowed: () => current === call && call.androidPlaybackAudio && routeAllowed(call) &&
      call.rtc.connectionState === 'connected' && !call.restartInProgress,
    muted: () => video.muted
  });
  if (channel.label === 'motion') return adoptMotionChannel(call, channel);
  if (channel.label === 'clipboard-images') {
    if (call.fileOnly || call.imageClipboard || !channel.ordered || channel.protocol !== '' ||
        channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null ||
        (call.role === 'host' && !call.permissions.includes('clipboard'))) {
      channel.close();
      return;
    }
    call.imageClipboard = makeImageClipboard({
      channel,
      allowed: () => canUseClipboard(call) && call.verifiedRouteGeneration === call.restartCount &&
        call.rtc.connectionState === 'connected' &&
        !call.restartInProgress && !call.inputRestartPending,
      read: () => api.clipboardImageRead(call.id),
      write: (png) => api.clipboardImageWrite(call.id, png),
      cancelPrompt: (purpose) => api.clipboardImageCancel(call.id, purpose),
      onChange: (available, sending) => {
        if (current !== call) return;
        $('send-clipboard-image').hidden = !available;
        $('send-clipboard-image').disabled = sending;
      },
      onStatus: (status) => { if (current === call) notice(status); }
    });
    call.imageClipboard.refresh();
    return;
  }
  if (channel.label === 'files') {
    if (call.files || (call.role === 'host' && !call.permissions.includes('files')) ||
        (call.fileOnly && (!channel.ordered || channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null))) {
      channel.close();
      return;
    }
    call.fileChannel = channel;
    call.files = makeFileSession({
      channel, session: call.id,
      isPermitted: () => isActiveCall(call) && routeAllowed(call) && call.permissions.includes('files'),
      canStart: () => !call.viewOnlyOverride,
      isFolderPermitted: () => call.verifiedRouteGeneration === call.restartCount && call.rtc.connectionState === 'connected' &&
        !call.restartInProgress && !call.inputRestartPending,
      browse: {
        role: call.role,
        ready: () => remoteFolderRouteReady(call) && (call.role === 'controller' || call.remoteFolderRoute?.accepted === true),
        previewReady: () => call.remoteFolderRoute?.accepted === true,
        configured: () => remoteFolderConfig?.configured === true,
        list: (folder, filter, offset) => api.listRemoteFolder({ id: call.id, folder, filter, offset }),
        offer: (entry, preview) => api.offerRemoteFolderFile({ id: call.id, entry, preview }),
        changed: (available) => {
          if (call === currentFileCall) $('parallel-browse-files').hidden = !available || call.role !== 'controller';
          else setRemoteFolderAvailability(call, available);
        }
      },
      onChange: (enabled) => {
        if (!isActiveCall(call)) return;
        if (call.fileOnly) enabled = enabled && call.rtc.connectionState === 'connected';
        enabled = enabled && !call.viewOnlyOverride;
        if (call === currentFileCall) {
          $('parallel-send-file').hidden = !enabled;
          if (enabled) reportEstablished(call);
          return;
        }
        $('send-file').hidden = !enabled;
        $('host-drop-window').hidden = call.role !== 'host' || !enabled;
        $('file-drop-hint').hidden = call.fileOnly || !enabled;
        if (call.fileOnly) {
          $('file-workspace-hint').textContent = enabled ? '拖入本机文件发送，或使用发送文件按钮。' : '等待文件通道连接…';
          if (enabled) reportEstablished(call);
        }
        if (!enabled) sessionSection.classList.remove('file-drop-active');
      },
      onFolderChange: (enabled, busy) => {
        if (!isActiveCall(call)) return;
        if (call === currentFileCall) {
          $('parallel-send-folder').hidden = !enabled;
          $('parallel-send-folder').disabled = busy;
          $('parallel-cancel-folder').hidden = !busy;
          $('parallel-send-file').disabled = busy;
          return;
        }
        $('send-folder').hidden = !enabled || Boolean(call.viewOnlyOverride);
        $('send-folder').disabled = busy;
        $('cancel-folder').hidden = !busy;
        $('send-file').disabled = busy;
      },
      onStatus: (text) => {
        if (call === currentFileCall) $('parallel-file-status').textContent = text;
        else if (current === call) $('file-status').textContent = text;
      }
    });
    channel.addEventListener('open', () => refreshRemoteFolderRoute(call));
    channel.addEventListener('close', () => refreshRemoteFolderRoute(call, true));
    refreshRemoteFolderRoute(call);
    if (call.fileOnly) {
      channel.addEventListener('close', run(async () => {
        if (!calls.has(call.id) || !isActiveCall(call)) return;
        call.closeMessage = '文件通道已关闭，请重新连接。';
        if (!call.establishedReported) call.directFailureReason = call.closeMessage;
        await api.close(call.id);
      }));
    }
    return;
  }
  if (call.fileOnly || call.tcpOnly || channel.label !== 'input' || call.channel) {
    channel.close();
    return;
  }
  call.channel = channel;
  channel.onopen = () => {
    if (current !== call || !routeAllowed(call)) return;
    if (typeof call.pendingViewOnly === 'boolean') {
      const enabled = call.pendingViewOnly;
      call.pendingViewOnly = undefined;
      setViewingMode(call, enabled);
    }
    if (!call.remoteApps && isMotionControl(channel)) {
      call.remoteApps = makeRemoteApps({
        role: call.role, route: () => call.role === 'host' ? remoteAppRoute(call) : canLaunchRemoteApp(call),
        generation: () => call.restartCount,
        canLaunch: () => canLaunchRemoteApp(call), send: (event) => sendData(call, event),
        setHostRoute: (verified, sequence, generation) => api.setSessionAppsRoute(call.id, verified, sequence, generation),
        readHostApps: () => api.sessionApps(call.id),
        launchHostApp: (app) => api.launchSessionApp(call.id, app),
        changed: () => refreshRemoteAppButton(call),
        status: (message) => { if (current === call) notice(message); }
      });
    }
    refreshViewingMode(call);
    sendViewingMode(call, true);
    call.imageClipboard?.refresh();
    $('quality-form').hidden = call.role !== 'controller';
    reportEstablished(call);
    call.remoteApps?.refresh();
    refreshControllerQuality(call);
    refreshScreenModes(call);
    if (call.role === 'host') {
      void announceSecureDesktop(call);
      sendHostDisplays(call);
      syncHostCursor(call);
      if (!call.previewChanging) {
        for (const slot of call.previewSlots || []) sendPreviewState(call, slot, 0, true);
      }
      sendPrivacyState(call);
      if (Array.isArray(profile?.macs) && profile.macs.length) {
        sendData(call, { type: 'host-info', macs: profile.macs });
      }
    }
    if (call.role === 'controller') {
      refreshPreview(call);
      if (canControl(call)) sendData(call, { type: 'virtual-display-query', v: 1 });
    }
  };
  channel.onclose = () => {
    if (current !== call) return;
    clearOutputMuteRoute(call);
    stopHostAnnotation(call);
    invalidateMiniRoute(call);
    updateMiniControls(call);
    call.remoteApps?.refresh(true);
    pauseControllerQuality(call);
    refreshScreenModes(call);
    refreshViewingMode(call);
    call.imageClipboard?.refresh();
    $('quality-form').hidden = true;
    $('remote-display-wrap').hidden = true;
    if (call.role === 'controller') {
      clearPreviewControllerBinding(call);
      call.keyboard?.clear();
      call.cursorOverlay?.reset();
      refreshPreview(call);
    }
    if (call.role === 'host' && current === call) {
      call.hostCursor?.stop();
      void stopHostPreview(call);
      suspendHostMotion(call, true);
      api.input(call.id, { type: 'release' }).catch(() => {});
    }
  };
  channel.onmessage = run(async ({ data }) => {
    if (current !== call || typeof data !== 'string' || data.length > 200000) return;
    let event;
    try { event = JSON.parse(data); } catch { return; }
    if (!event || typeof event.type !== 'string') return;
    if (event.type === 'cursor-state') {
      if (viewerCursorControl(call) && data.length <= 200 &&
          (!call.displayId || call.displayId === event.display || call.displaySwitch?.target === event.display)) {
        call.cursorOverlay.state(event);
      }
      return;
    }
    if (event.type === 'cursor-bitmap') {
      if (viewerCursorControl(call) && data.length <= 28000) call.cursorOverlay.bitmap(event);
      return;
    }
    if (event.type === 'gamepad-release') {
      if (call.role === 'host' && call.gamepadState?.live && canControl(call) && routeAllowed(call) &&
          data.length <= 96 && event.v === 1) {
        void api.gamepadRelease(call.id, event.seq).catch(() => {});
      }
      return;
    }
    if (event.type === 'host-output-mute-state') {
      if (channel === call.channel && data.length <= 220) receiveOutputMuteState(call, event);
      return;
    }
    if (event.type === 'host-output-mute') {
      if (call.role === 'host' && channel === call.channel && data.length <= 150 && event.v === 1 &&
          typeof event.muted === 'boolean' && typeof event.request === 'string' && outputMuteRequestId.test(event.request) &&
          outputMuteRoute(call) && canControl(call) && performance.now() >= (call.nextOutputMuteRequest || 0)) {
        call.nextOutputMuteRequest = performance.now() + 450;
        if (event.muted && !hostOutputAudioLive(call)) {
          publishOutputMute(call, { available: false, muted: call.outputMuteActive, ok: false }, event.request);
        } else await changeHostOutputMute(call, event.muted, event.request);
      }
      return;
    }
    if (event.type === 'display-input') {
      if (call.role === 'host') await receiveHostPreviewInput(call, event, data.length);
      return;
    }
    if (event.type === 'view-ink-ready' || event.type === 'view-ink-stop') {
      receiveViewerAnnotation(call, event, channel, data.length);
      return;
    }
    if (event.type === 'view-ink-hello' || event.type === 'view-ink' || event.type === 'view-ink-end') {
      await receiveHostAnnotation(call, event, data.length);
      return;
    }
    if (event.type === 'view-only-state') {
      if (call.role === 'host' && call.permissions.includes('input') && channel.ordered &&
          channel.maxRetransmits === null && channel.maxPacketLifeTime === null &&
          data.length <= 64 && typeof event.enabled === 'boolean') {
        if (routeAllowed(call)) setViewingMode(call, event.enabled);
        else call.pendingViewOnly = event.enabled;
      }
      return;
    }
    if (event.type === 'remote-apps' || event.type === 'remote-apps-request' || event.type === 'remote-app-launch' ||
        event.type === 'remote-app-result') {
      if (data.length <= 8192) await call.remoteApps?.receive(event, new TextEncoder().encode(data).byteLength);
      return;
    }
    if (!routeAllowed(call)) {
      if (call.motionInput && ['trackpad-begin', 'trackpad-commit', 'motion-fence', 'release'].includes(event.type) && data.length <= 420 &&
          acceptInputRate(call)) await receiveReliableInput(call, event, data.length, channel);
      return;
    }
    if (event.type === 'latency-ping' && call.role === 'host') {
      const now = performance.now();
      if (data.length <= 96 && Number.isSafeInteger(event.nonce) && event.nonce > 0 &&
          now - (call.lastPingAt ?? -Infinity) >= 500) {
        call.lastPingAt = now;
        sendData(call, { type: 'latency-pong', nonce: event.nonce });
      }
    } else if (event.type === 'latency-pong' && call.role === 'controller') {
      if (call.pendingPing?.nonce === event.nonce) {
        call.controlRttAt = performance.now();
        call.controlRtt = Math.round(call.controlRttAt - call.pendingPing.sentAt);
        call.pendingPing = undefined;
      }
    } else if (event.type === 'screen-mode-query' && call.role === 'host') {
      const now = performance.now();
      if (data.length <= 48 && now - (call.screenModeQueryAt ?? -Infinity) >= 750) {
        call.screenModeQueryAt = now;
        await sendHostScreenModes(call);
      }
    } else if (event.type === 'screen-mode-set' && call.role === 'host') {
      if (data.length <= 192) await applyHostScreenMode(call, event);
    } else if (event.type === 'screen-mode-list' && call.role === 'controller') {
      if (data.length <= 4096) receiveScreenModeCatalog(call, event);
    } else if (event.type === 'screen-mode-result' && call.role === 'controller') {
      if (data.length <= 192) receiveScreenModeResult(call, event);
    } else if (event.type === 'quality' && call.role === 'host') {
      if (data.length <= 200) await applyHostQuality(call, event);
    } else if (event.type === 'hdr-media-offer' && call.role === 'controller' && channel === call.channel) {
      await receiveNativeOffer(call, event);
    } else if (event.type === 'hdr-media-ended' && call.role === 'controller' && channel === call.channel) {
      if (call.nativeViewer?.request === event.request) stopNativeViewer(call, false);
    } else if (event.type === 'hdr-media-start' && call.role === 'host') {
      if (channel === call.channel && data.length <= 96) await beginHostHdrMedia(call, event);
    } else if (event.type === 'hdr-media-answer' && call.role === 'host') {
      if (channel === call.channel && data.length <= 105000 && event.request === call.hdrMediaRequest) {
        const accepted = await api.answerHdrMedia({ id: call.id, request: event.request, sdp: event.sdp }).catch(() => false);
        if (!accepted && event.request === call.hdrMediaRequest) stopHostHdrMedia(call);
      }
    } else if (event.type === 'hdr-media-stop' && call.role === 'host') {
      if (channel === call.channel && typeof event.request === 'string' &&
          (event.request === call.hdrMediaRequest || event.request === call.pendingHdrStart?.request)) {
        stopHostHdrMedia(call, false);
      }
    } else if (event.type === 'hdr-media-presented' && call.role === 'host') {
      if (channel === call.channel && call.hdrMediaRequest && event.request === call.hdrMediaRequest &&
          data.length <= 100 && !call.hdrMediaPresented) {
        call.hdrSourcePaused = false;
        call.hdrMediaPresented = true;
        void setHostEncoding(call, call.lastQuality || autoQuality).catch(() => {});
      }
    } else if (event.type === 'switch-display' && call.role === 'host') {
      if (data.length <= 160 && typeof event.display === 'string' && event.display.length <= 64) {
        if (call.motionInput && !call.viewOnlyOverride) await queueTrackpadInput(call, async () => {
          suspendHostMotion(call);
          await switchHostDisplay(call, event.display);
        });
        else await switchHostDisplay(call, event.display);
      }
    } else if (['virtual-display-query', 'virtual-display-create', 'virtual-display-remove',
        'super-screen-enter', 'super-screen-exit', 'wireless-display-enter', 'wireless-display-exit'].includes(event.type) &&
        call.role === 'host') {
      if (data.length <= 256 && canControl(call)) {
        const actionMap = {
          'virtual-display-query': 'query',
          'virtual-display-create': 'create',
          'virtual-display-remove': 'remove',
          'super-screen-enter': 'super-enter',
          'super-screen-exit': 'super-exit',
          'wireless-display-enter': 'wireless-enter',
          'wireless-display-exit': 'wireless-exit'
        };
        const action = actionMap[event.type];
        const changesTopology = action !== 'query';
        if (changesTopology && (call.privacyActive || call.changingVirtualTopology || call.switchingDisplay || call.promotingNativeCapture)) return;
        if (changesTopology) {
          call.changingVirtualTopology = true;
          call.hostCursor?.stop();
        }
        try {
          const res = await api.sessionVirtualDisplay({ id: call.id, action, spec: event }).catch(() => ({ ok: false, available: false }));
          if (current !== call) return;
          if (res?.ok && res.displayId && ['super-enter', 'wireless-enter'].includes(action)) {
            await switchHostDisplay(call, res.displayId).catch(() => {});
          } else if (['create', 'remove', 'super-exit', 'wireless-exit'].includes(action)) {
            await fetchProfile().catch(() => {});
            if (current === call) {
              if (!profile.displays.some((d) => d.id === call.displayId) && profile.displays[0]) {
                await switchHostDisplay(call, profile.displays[0].id).catch(() => {});
              } else sendHostDisplays(call);
            }
          }
          sendData(call, { type: 'virtual-display-state', v: 1, ...res });
        } finally {
          if (changesTopology) {
            call.changingVirtualTopology = false;
            if (current === call && call.nativeCapture?.failed) void restoreHostVideo(call);
            else if (current === call && call.videoSender?.track?.readyState === 'ended') void api.close(call.id).catch(() => {});
            else syncHostCursor(call);
          }
        }
      }
    } else if (event.type === 'virtual-display-state' && call.role === 'controller') {
      getVirtualDisplayUi().updateRemoteState(event);
      $('session-virtual-displays').hidden = !canControl(call) || event.available !== true;
    } else if (event.type === 'preview-display' && call.role === 'host') {
      if (data.length <= 240 && typeof event.display === 'string' && event.display.length <= 64 &&
          Number.isSafeInteger(event.request) && event.request > 0) {
        if (event.inputVersion === 1) call.previewInteractive = true;
        const slotIndex = Number.isInteger(event.slot) && event.slot >= 0 && event.slot < maxPreviewSlots ? event.slot : 0;
        await setHostPreview(call, event.display, event.request, slotIndex);
      }
    } else if (event.type === 'privacy' && call.role === 'host') {
      if (data.length <= 96 && canControl(call) && typeof event.enabled === 'boolean') {
        await setHostPrivacy(call, event.enabled, true);
      }
    } else if (event.type === 'displays' && call.role === 'controller') {
      if (Array.isArray(event.displays) && event.displays.length > 0) {
        if (event.nativeAvc && !call.nativeAvcSupported) {
          call.nativeAvcSupported = true;
          if (call.qualityControl?.ready && call.qualityControl.restored) requestNativeViewer(call, call.qualityControl.saved);
        }
        const select = $('remote-display');
        select.replaceChildren(...event.displays.slice(0, 16).map((item) => {
          const opt = document.createElement('option');
          opt.value = String(item.id);
          opt.textContent = String(item.label || '显示器') + (item.width && item.height ? ' · ' + item.width + '×' + item.height : '');
          return opt;
        }));
        if (event.current && [...select.options].some((option) => option.value === String(event.current))) {
          call.displayId = String(event.current);
          call.cursorOverlay?.sync();
          select.value = call.displayId;
          if (call.displaySwitch?.target === call.displayId && !call.displaySwitch.explicit) {
            confirmDisplaySwitch(call);
          }
        }
        call.supportsDisplaySwitchResult = event.switchResult === true;
        if (event.powerRequestVersion === 1) call.powerRequestVersion = 1;
        $('remote-display-wrap').hidden = event.displays.length < 2;
        call.remoteDisplays = event.displays.slice(0, 16).map((item, idx) => ({
          id: String(item.id),
          label: String(item.label || '显示器') + (item.width && item.height ? ' · ' + item.width + '×' + item.height : ''),
          scaleFactor: Number.isFinite(item.scaleFactor) && item.scaleFactor >= 0.5 && item.scaleFactor <= 4
            ? item.scaleFactor : 1,
          index: idx
        }));
        const announcedMids = Array.isArray(event.previewMids) ? event.previewMids :
          (typeof event.previewMid === 'string' ? [event.previewMid] : []);
        for (const slot of controllerPreviewSlots(call)) {
          slot.supported = previewSlotSharesPrimaryTransport(call, slot) &&
            slot.transceiver?.currentDirection === 'recvonly' &&
            slot.transceiver.mid !== null && announcedMids.includes(slot.transceiver.mid);
        }
        call.previewSupported = controllerPreviewSlots(call).some((slot) => slot.supported);
        refreshPreview(call);
        refreshScreenModes(call);
        refreshViewingMode(call);
      }
    } else if (event.type === 'display-switch-result' && call.role === 'controller') {
      const request = call.displaySwitch;
      if (request?.target === event.display && typeof event.ok === 'boolean' &&
          call.displayId === (event.ok ? request.target : request.previous)) {
        confirmDisplaySwitch(call, event.ok ? '' : '切换显示器失败。');
      }
    } else if (event.type === 'preview-state' && call.role === 'controller') {
      const slot = controllerPreviewSlots(call).find((entry) => entry.supported && entry.transceiver.mid === event.mid);
      if (!slot || typeof event.display !== 'string' ||
          typeof event.ok !== 'boolean' || !Number.isSafeInteger(event.request) || event.request < 0) return;
      if (event.request > 0) {
        if (!slot.request && event.request === call.previewSequence) {
          slot.displayId = event.display;
          if (slot.index === 0) call.previewId = slot.displayId;
          updatePreviewControllerBinding(call, slot, event);
          refreshPreview(call);
          return;
        }
        if (event.request !== slot.request?.request) return;
        clearTimeout(slot.request.timeout);
        slot.request = undefined;
        notice(event.ok ? '' : '无法预览该显示器。');
        if (!event.ok) slot.autoDetach = false;
      }
      if (event.ok || event.request !== 0) {
        slot.displayId = event.display;
        if (slot.index === 0) call.previewId = slot.displayId;
      }
      updatePreviewControllerBinding(call, slot, event);
      refreshPreview(call);
      if (slot.autoDetach && slot.displayId && slot.media) {
        slot.autoDetach = false;
        openPreviewWindowForSlot(call, slot);
      }
    } else if (event.type === 'privacy-state' && call.role === 'controller') {
      if (data.length <= 96 && typeof event.enabled === 'boolean') showPrivacyState(call, event);
    } else if (event.type === 'secure-desktop-state' && call.role === 'controller') {
      if (data.length <= 96 && typeof event.locked === 'boolean') {
        const canSignIn = event.locked && event.canSignIn === true;
        if (Boolean(call.remoteSecureDesktop) === event.locked && Boolean(call.remoteWindowsSignIn) === canSignIn) return;
        if (event.locked) releaseInput();
        if (event.locked) stopNativeViewer(call);
        call.remoteSecureDesktop = event.locked;
        call.remoteWindowsSignIn = canSignIn;
        if (!event.locked) {
          clearTimeout(call.windowsSignInPending);
          call.windowsSignInPending = undefined;
          closeWindowsSignInDialog();
          showPowerStatus('');
        }
        if (powerDialog?.call === call) closePowerDialog();
        refreshViewingMode(call);
        notice(event.locked
          ? (canSignIn ? 'Windows 已锁定，点击「一键解锁」。' : 'Windows 已锁定，等待解锁后恢复桌面。')
          : '被控电脑已解除锁屏，恢复桌面显示。');
      }
    } else if (event.type === 'windows-sign-in' && call.role === 'host') {
      if (data.length <= 864 && call.hostSecureDesktop && powerRouteReady(call) && typeof event.password === 'string') {
        const accepted = await api.windowsSignIn(call.id, event.password).catch(() => false);
        event.password = '';
        sendData(call, { type: 'windows-sign-in-result', accepted: accepted === true });
      }
    } else if (event.type === 'windows-sign-in-result' && call.role === 'controller') {
      if (data.length <= 80 && call.windowsSignInPending && event.accepted === false) {
        clearTimeout(call.windowsSignInPending);
        call.windowsSignInPending = undefined;
        showPowerStatus('Windows 登录服务暂时无法处理请求。');
        refreshViewingMode(call);
      }
    } else if (event.type === 'host-info' && call.role === 'controller') {
      if (Array.isArray(event.macs) && event.macs.length && call.peer) {
        api.saveMacs(call.peer, event.macs).catch(() => {});
      }
    } else if (event.type === 'motion-ready' && call.role === 'controller') {
      if (data.length <= 80 && call.pointerMotionChannel?.readyState === 'open' && controllerPointerReady(call)) {
        call.pointerMotion?.acknowledge(event.epoch);
      }
    } else if (event.type === 'host-video-stats' && call.role === 'controller') {
      const now = performance.now();
      if (data.length <= 260 && call.permissions.includes('view') &&
          now - (call.remoteHostVideoAt ?? -Infinity) >= 500) {
        const summary = describeHostVideo(event);
        if (summary) {
          call.remoteHostVideoAt = now;
          showHostVideo(summary);
        }
      }
    } else if (event.type === 'power' && call.role === 'host') {
      if (data.length <= 144 && powerRouteReady(call) && powerActions.has(event.action) &&
          (event.request === undefined || (typeof event.request === 'string' && /^[a-f0-9]{32}$/.test(event.request)))) {
        let ok = false;
        try { ok = Boolean(await api.power(call.id, event.action, event.request)); } catch {}
        sendData(call, { type: 'power-result', action: event.action, request: event.request, ok });
      }
    } else if (event.type === 'power-result' && call.role === 'controller') {
      const pending = call.pendingPower;
      if (data.length <= 144 && pending && pending.action === event.action && pending.request === event.request &&
          pending.generation === call.restartCount && typeof event.ok === 'boolean') {
        clearPendingPower(call);
        showPowerStatus(event.ok ? `被控电脑已接受${powerActions.get(event.action)}请求。` :
          `被控电脑未接受${powerActions.get(event.action)}请求。`);
      }
    } else if (event.type === 'quality-result' && call.role === 'controller') {
      if (data.length <= 420) await receiveControllerQuality(call, event);
    } else if (event.type === 'clipboard') {
      if (canUseClipboard(call)) await api.clipboardWrite(call.id, event.text);
    } else if (call.role === 'host' && canControl(call) && data.length <= 4200) {
      if (!acceptInputRate(call)) return;
      await receiveReliableInput(call, event, data.length, channel);
    }
  });
}

const directTimeout = 12_000;
const directFailure = '未能建立 UDP 直连。请检查两端网络后重试。';

const loginPeers = new Map();

function dropLogin(id, notify = false) {
  const entry = loginPeers.get(id);
  if (!entry) return;
  loginPeers.delete(id);
  clearTimeout(entry.retry);
  entry.rtc.close();
  if (notify) void api.loginSignal(id, 'close').catch(() => {});
}

async function prepareLogin({ id, sdp }) {
  if (loginPeers.has(id)) return;
  const rtc = new RTCPeerConnection(iceConfiguration());
  const entry = { rtc, incoming: [], channels: [] };
  loginPeers.set(id, entry);
  const live = () => loginPeers.get(id) === entry;
  const fail = () => { if (live()) dropLogin(id, true); };
  rtc.onicecandidate = ({ candidate }) => {
    if (candidate && live()) void api.loginSignal(id, 'candidate', { candidate: candidate.toJSON() }).catch(fail);
  };
  rtc.onconnectionstatechange = () => {
    if (['disconnected', 'failed', 'closed'].includes(rtc.connectionState)) fail();
  };
  rtc.ondatachannel = ({ channel }) => {
    if (!live()) return channel.close();
    if (channel.label !== 'login-v1') {
      // The controller may open the real channels just before its signed offer arrives.
      if (!entry.confirmed || entry.channels.length >= 8) return channel.close();
      entry.channels.push(channel);
      return;
    }
    if (entry.login) return channel.close();
    entry.login = channel;
    channel.onclose = fail;
    const confirm = async () => {
      if (!live() || entry.confirming || channel.readyState !== 'open') return;
      entry.confirming = true;
      const stats = await rtc.getStats();
      if (!live() || entry.confirmed) return;
      const pair = selectedIcePair(stats, true);
      const local = stats.get(pair?.localCandidateId);
      const remote = stats.get(pair?.remoteCandidateId);
      // SCTP may open before Chromium has published the nominated pair to getStats().
      if (!local || !remote || pair.state !== 'succeeded') {
        entry.retries = (entry.retries || 0) + 1;
        if (entry.retries > 20) return fail();
        entry.confirming = false;
        entry.retry = setTimeout(() => void confirm().catch(fail), 50);
        return;
      }
      if (!isDirectUdpPair(local, remote)) return fail();
      if (!await api.loginSignal(id, 'connected') || !live()) return fail();
      entry.confirmed = true;
      channel.send('ready');
    };
    channel.onopen = () => void confirm().catch(fail);
    if (channel.readyState === 'open') channel.onopen();
  };
  try {
    await rtc.setRemoteDescription({ type: 'offer', sdp });
    if (!live()) return;
    entry.remoteSet = true;
    await flushIncoming(entry);
    await rtc.setLocalDescription(await rtc.createAnswer());
    if (live() && !await api.loginSignal(id, 'answer', { sdp: rtc.localDescription.sdp })) fail();
  } catch { fail(); }
}

function takeLogin(id) {
  const entry = loginPeers.get(id);
  if (!entry?.confirmed || entry.rtc.connectionState !== 'connected' || entry.login.readyState !== 'open') {
    dropLogin(id);
    return;
  }
  loginPeers.delete(id);
  entry.login.onclose = null;
  entry.login.close();
  return entry;
}

function createCall(id, role, peer, requested, directOnly, diagnosticId, login) {
  if (directOnly !== true) throw Error('连接需要双方确认仅 UDP 直连。');
  const rtc = login?.rtc ?? new RTCPeerConnection(iceConfiguration());
  const fileOnly = isFileOnly(requested);
  const tcpOnly = isTcpOnly(requested);
  const dataOnly = fileOnly || tcpOnly;
  const call = {
    id, role, peer, rtc, fileOnly, tcpOnly, dataOnly, directOnly, diagnosticId, permissions: role === 'host' ? requested : [], incoming: [], outgoing: [],
    canSendCandidates: false, remoteSet: false, restartCount: 0, statsTimer: null,
    ...(role === 'host' && requested.includes('input') && {
      inputEventTimes: [], motionInput: createMotionInput(), inputQueue: Promise.resolve(), inputGeneration: 0
    }),
    announcedCandidates: { local: new Map(), remote: new Map() }
  };
  calls.set(id, call);
  const parallel = fileOnly && Boolean(current && !current.fileOnly);
  if (parallel) {
    currentFileCall = call;
    $('parallel-file-bar').hidden = false;
    $('parallel-file-title').textContent = '并行独立文件会话 · ' + (devices.find((device) => device.id === peer)?.name || '对端设备');
    $('parallel-send-file').hidden = true;
    $('parallel-send-folder').hidden = true;
    $('parallel-cancel-folder').hidden = true;
    $('parallel-browse-files').hidden = true;
    $('parallel-file-status').textContent = '正在建立独立文件 UDP 直连…';
  } else {
    current = call;
    outputMuteStatus();
    renderOutputMute(call);
    if (remoteAppDialog) closeRemoteAppDialog();
    $('host-remote-apps').disabled = true;
    $('session-remote-apps').hidden = true;
    showLastIceDiagnostics();
    $('session').hidden = false;
    $('session-shortcuts').hidden = dataOnly || role !== 'controller';
    sessionSection.classList.remove('hide-network-status');
    $('session-title').textContent = fileOnly ? '文件传输' : tcpOnly ? '独立 TCP 端口映射（无画面）' : role === 'host' ? '本机正在共享屏幕' : '远程会话';
    $('session-meta').textContent = '正在建立 UDP 直连';
    $('session-audio').hidden = true;
    $('session-audio').textContent = '';
    $('file-workspace').hidden = !fileOnly;
    $('file-peer').textContent = fileOnly ? devices.find((device) => device.id === peer)?.name || '对端设备' : '';
    $('file-workspace-hint').textContent = fileOnly ? '等待文件通道连接…' : '';
    $('actual-video').textContent = '';
    $('actual-video').hidden = dataOnly || role === 'host';
    showHostVideo('');
    $('ice-diagnostics').open = false;
    showIceDiagnostics(call);
    $('toggle-fullscreen').hidden = dataOnly || role === 'host';
    $('session-mini').hidden = true;
    $('mini-opacity').value = '100';
    $('mini-opacity-value').value = '100%';
    $('toggle-mute').hidden = dataOnly || role === 'host';
    $('toggle-mute').textContent = '静音';
    video.muted = false;
    $('remote-display-wrap').hidden = true;
    $('remote-display').disabled = false;
    $('screen-mode-wrap').hidden = true;
    $('screen-mode-status').textContent = '';
    refreshPreview(call);
    $('toggle-privacy').hidden = dataOnly || role !== 'host';
    $('toggle-privacy').textContent = '开启防窥屏';
    if ($('session-lock-on-disconnect-wrap')) {
      $('session-lock-on-disconnect-wrap').hidden = dataOnly || role !== 'host';
      $('session-lock-on-disconnect').checked = profile?.lockOnDisconnect === true;
    }
    $('remote-power').hidden = true;
    if ($('session-screenshot')) $('session-screenshot').hidden = dataOnly || role !== 'controller';
    showPowerStatus('');
    $('toggle-view-only').hidden = true;
    $('session-key-map').hidden = true;
    $('quality-form').reset();
    $('quality-form').hidden = true;
    setQualityControlsDisabled(true);
    $('quality-result').textContent = '';
    video.hidden = dataOnly || role === 'host';
    $('send-clipboard').hidden = true;
    $('send-clipboard-image').hidden = true;
    $('send-clipboard-image').disabled = false;
    $('send-file').hidden = true;
    $('host-drop-window').hidden = true;
    const peerInfo = devices.find((device) => device.id === peer);
    $('open-parallel-files').hidden = dataOnly || role !== 'controller' || !peerInfo?.remembered ||
      !(peerInfo.authorizedPermissions || peerInfo.permissions)?.includes('files');
    $('browse-remote-files').hidden = true;
    $('send-file').disabled = false;
    $('send-folder').hidden = true;
    $('send-folder').disabled = false;
    $('cancel-folder').hidden = true;
    $('file-drop-hint').hidden = true;
    sessionSection.classList.remove('file-drop-active');
    $('file-status').textContent = '';
    refreshViewingMode(call);
    renderDevices();
  }

  rtc.onicecandidate = (event) => {
    if (!isActiveCall(call) || !event.candidate) return;
    const candidate = event.candidate.toJSON();
    noteDirectCandidate(call, 'local', candidate.candidate);
    if (call.canSendCandidates) api.signal(id, 'candidate', { candidate }).catch(() => {});
    else if (call.outgoing.length < 96) call.outgoing.push(candidate);
  };
  rtc.ontrack = ({ track, transceiver }) => {
    if (dataOnly || role !== 'controller' || call !== current) return;
    const previewSlot = controllerPreviewSlots(call).find((slot) => slot.transceiver === transceiver);
    if (previewSlot) {
      previewSlot.media = new MediaStream([track]);
      if (previewSlot.index === 0) call.previewMedia = previewSlot.media;
      refreshPreview(call);
      if (previewSlot.autoDetach && previewSlot.displayId) {
        previewSlot.autoDetach = false;
        openPreviewWindowForSlot(call, previewSlot);
      }
      return;
    }
    if (!call.media) call.media = new MediaStream();
    call.media.addTrack(track);
    if (routeAllowed(call)) playRemote(call);
  };
  rtc.ondatachannel = ({ channel }) => adoptChannel(call, channel);
  if (login) for (const channel of login.channels) adoptChannel(call, channel);
  rtc.onconnectionstatechange = () => {
    if (!isActiveCall(call)) return;
    const state = rtc.connectionState;
    if (call === currentFileCall) {
      if (state === 'connected') void showPath(call);
      else if (state === 'disconnected' || state === 'failed') {
        call.directPathVerified = false;
        call.files?.refresh();
        refreshRemoteFolderRoute(call, true);
        $('parallel-file-status').textContent = '并行文件连接中断，正在重试…';
      }
      return;
    }
    if (state === 'connected') {
      void showPath(call);
    } else if (state === 'disconnected' || state === 'failed') {
      call.hostCursor?.stop();
      stopNativeViewer(call);
      call.directPathVerified = false;
      call.androidShareAudio?.refresh();
      clearOutputMuteRoute(call);
      syncTcpMapSession(call, true);
      syncDiskMountSession(call, true);
      syncGamepadSession(call, true);
      clearPendingPower(call);
      stopHostAnnotation(call);
      revokeHostPreviewInput(call, false);
      refreshViewingMode(call);
      invalidateMiniRoute(call);
      updateMiniControls(call);
      call.remoteApps?.refresh(true);
      pauseControllerQuality(call);
      refreshScreenModes(call);
      call.imageClipboard?.refresh();
      if (role === 'controller') {
        clearPreviewControllerBinding(call);
        call.keyboard?.clear();
        closeVideoCadence(call);
        call.cursorOverlay?.sync();
        video.srcObject = null;
        refreshPreview(call);
      }
      call.controlRtt = undefined;
      call.pathTiming = call.lastMeasuredRtt = undefined;
      $('path-timing').hidden = true;
      call.pendingPing = undefined;
      call.hostVideoSnapshot = undefined;
      call.remoteHostVideoAt = undefined;
      showHostVideo('');
      $('session-meta').textContent = '连接中断，正在恢复';
      call.files?.refresh();
      refreshRemoteFolderRoute(call, true);
      if (role === 'host') {
        if (!dataOnly) {
          suspendHostMotion(call, true);
          api.input(id, { type: 'release' }).catch(() => {});
        }
      } else {
        if (!dataOnly) {
          call.resetRemoteInput = call.connectedOnce;
          clearPendingMove();
        }
        const delay = scheduleDirectRestart(call);
        armRecoveryDeadline(call, directTimeout + (call.repeatDirectRestart ? delay : 0));
      }
      if (role === 'host') armRecoveryDeadline(call, directTimeout + (call.connectedOnce ? repeatRestartMaxDelay : 0));
    }
  };
  call.statsTimer = setInterval(() => {
    if (rtc.connectionState === 'connected') void showPath(call);
    else void captureIceDiagnostics(call);
  }, 1200);
  return call;
}

function playRemote(call) {
  if (call.media && video.srcObject !== call.media) video.srcObject = call.media;
  if (!call.media) return;
  call.cursorOverlay?.sync();
  if (call === current && call.role === 'controller' && !call.frameCadence) {
    call.frameCadence = watchFrameCadence(video, () => current === call && video.srcObject === call.media);
  }
  video.play().catch(() => {});
}

function closeVideoCadence(call) {
  call.frameCadence?.close();
  call.frameCadence = undefined;
  if (call === current) $('presented-video').hidden = true;
}

async function showPath(call) {
  if (!isActiveCall(call) || call.rtc.connectionState !== 'connected') return;
  try {
    const track = call.videoSender?.track;
    const generation = call.restartCount;
    const routeCanBeVerified = !call.restartInProgress && !call.inputRestartPending;
    const stats = await call.rtc.getStats();
    if (!isActiveCall(call) || call.rtc.connectionState !== 'connected' || call.restartCount !== generation) return;
    const pair = selectedIcePair(stats, true);
    const local = stats.get(pair?.localCandidateId);
    const remote = stats.get(pair?.remoteCandidateId);
    if (call === currentFileCall) {
      if (!pair || !local || !remote) return;
      if (!isDirectUdpPair(local, remote)) {
        call.directPathVerified = false;
        call.files?.refreshFolder();
        refreshRemoteFolderRoute(call, true);
        await api.close(call.id);
        return;
      }
      if (!call.directPathVerified) {
        call.directPathVerified = true;
        call.verifiedRouteGeneration = generation;
        call.files?.refresh();
        refreshRemoteFolderRoute(call);
        $('parallel-file-status').textContent = '并行文件通道已通过 UDP 直连就绪。';
      }
      return;
    }
    updateIceDiagnostics(call, stats, pair ?? null);
    if (call.restartInProgress || (call.usingRelay && call.inputRestartPending) || !pair || !local || !remote) {
      if (!call.directPathVerified && !call.restartInProgress && call.rtc.connectionState === 'connected' &&
          (call.fastPathRetries || 0) < 20 && !call.fastPathTimer) {
        call.fastPathRetries = (call.fastPathRetries || 0) + 1;
        call.fastPathTimer = setTimeout(() => {
          call.fastPathTimer = undefined;
          if (isActiveCall(call) && call.rtc.connectionState === 'connected' && !call.directPathVerified) {
            void showPath(call);
          }
        }, 50);
      }
      return;
    }
    call.hostPair = local?.candidateType === 'host' && remote?.candidateType === 'host';
    const validPath = call.usingRelay
      ? [local, remote].every((item) => item?.protocol === 'udp' && item.candidateType === 'relay')
      : isDirectUdpPair(local, remote);
    if (!validPath) {
      stopNativeViewer(call, false);
      call.directPathVerified = false;
      clearOutputMuteRoute(call);
      syncTcpMapSession(call, true);
      syncDiskMountSession(call, true);
      syncGamepadSession(call, true);
      stopHostAnnotation(call);
      revokeHostPreviewInput(call, false);
      refreshViewingMode(call);
      invalidateMiniRoute(call);
      updateMiniControls(call);
      call.remoteApps?.refresh(true);
      pauseControllerQuality(call);
      refreshScreenModes(call);
      call.imageClipboard?.refresh();
      call.files?.refreshFolder();
      refreshRemoteFolderRoute(call, true);
      if (call.role === 'controller') {
        clearPreviewControllerBinding(call);
        closeVideoCadence(call);
        call.cursorOverlay?.reset();
        video.srcObject = null;
        refreshPreview(call);
      }
      call.closeMessage = call.usingRelay ? '服务器中继路径校验失败。' : directFailure;
      call.directFailureReason = call.closeMessage;
      await (call.role === 'controller' ? api.reportControllerFailure(call.id, 'direct-unavailable') : api.close(call.id));
      return;
    }
    if (!call.directPathVerified) {
      clearTimeout(call.fastPathTimer);
      call.fastPathTimer = undefined;
      call.fastPathRetries = 0;
      call.directPathVerified = true;
      playRemote(call);
      call.files?.refresh();
      if (call.channel?.readyState === 'open') call.channel.onopen();
      finishRecovery(call);
    }
    if (routeCanBeVerified && !call.inputRestartPending) call.verifiedRouteGeneration = generation;
    if (call.role === 'host') syncHostCursor(call);
    if (call.role === 'host' && profile.hostOutputMuteAllowed) {
      const source = [...stats.values()].find((entry) => entry.type === 'media-source' && entry.kind === 'audio' &&
        entry.trackIdentifier === call.hostAudioTrack?.id);
      const previous = call.outputAudioSample;
      let audioPresent = source?.audioLevel >= 0.004;
      if (previous?.id === source?.id && source?.totalSamplesDuration > previous?.totalSamplesDuration) {
        const duration = source.totalSamplesDuration - previous.totalSamplesDuration;
        const energy = source.totalAudioEnergy - previous.totalAudioEnergy;
        audioPresent = energy / duration >= 0.000016;
      }
      call.outputAudioSample = source;
      if (audioPresent) call.outputAudioAt = performance.now();
      void refreshHostOutputMute(call, false, audioPresent);
    } else renderOutputMute(call);
    refreshRemoteFolderRoute(call);
    syncTcpMapSession(call);
    syncDiskMountSession(call);
    syncGamepadSession(call);
    if (call.role === 'controller' && !call.dataOnly) {
      $('remote-power').hidden = !powerRouteReady(call);
      $('windows-sign-in').hidden = !windowsSignInReady(call);
      if (powerDialog?.call === call && !powerRouteReady(call)) closePowerDialog();
    }
    if (call.role === 'host') void refreshHostPreviewInput(call);
    if (call.role === 'controller' && call.previewSupported) refreshPreviewWindow(call);
    sendViewingMode(call);
    updateMiniControls(call);
    call.remoteApps?.refresh();
    refreshControllerQuality(call);
    refreshScreenModes(call);
    refreshRemoteAppButton(call);
    call.imageClipboard?.refresh();
    call.files?.refreshFolder();
    if (call.resetRemoteInput && sendData(call, { type: 'release' })) call.resetRemoteInput = false;
    if (call.role === 'controller' && performance.now() - (call.remoteHostVideoAt ?? 0) >= 4000) showHostVideo('');
    if (call.role === 'host' && call.permissions.includes('view') && call.channel?.readyState === 'open' &&
        !call.switchingDisplay && track?.readyState === 'live' && track === call.videoSender.track) {
      const { snapshot, packet } = sampleHostVideoStats(stats, call.hostVideoSnapshot, track.id);
      call.hostVideoSnapshot = snapshot;
      recordEncoderResult(stats, snapshot.outbound);
      showHostVideo(describeHostVideo(packet));
      const now = performance.now();
      void applyAutomaticFrameBudget(call, track, snapshot.outbound, packet, now);
      if (packet && call.channel.bufferedAmount === 0 && now - (call.lastHostVideoStatsAt ?? -Infinity) >= 1000 &&
          sendData(call, packet)) {
        call.lastHostVideoStatsAt = now;
      }
    }
    const mode = pathLabel(local, remote);
    const pathTiming = sampleSelectedPath(call.pathTiming, pair);
    call.pathTiming = pathTiming.snapshot;
    if (pathTiming.samples) call.lastMeasuredRtt = { id: pair.id, at: performance.now(), ...pathTiming };
    const measured = call.lastMeasuredRtt;
    const latest = pathTiming.latest === undefined ? '' : ' · 网络 RTT ' + pathTiming.latest + ' ms';
    const input = Number.isFinite(call.controlRtt) && performance.now() - call.controlRttAt < 4500
      ? ' · 输入通道 RTT ' + call.controlRtt + ' ms' : '';
    const controlLabel = call.fileOnly ? '' : call.permissions.includes('input')
      ? (call.viewOnlyOverride ? ' · 仅观看(已暂停操控)' : ' · 可操控')
      : ' · 仅观看';
    $('session-meta').textContent = mode + latest + input + controlLabel;
    const recent = measured?.id === pair.id ? performance.now() - measured.at : Infinity;
    const pathView = $('path-timing');
    pathView.textContent = recent <= 10_000
      ? `链路探测均值 ${measured.average} ms · 最近一组 ${measured.samples} 次应答 · ${Math.round(recent / 1000)} 秒前`
      : '';
    pathView.hidden = !pathView.textContent;
    if (!call.fileOnly && call.role === 'controller' && (!call.pendingPing || performance.now() - call.pendingPing.sentAt > 3000)) {
      call.pingNonce = (call.pingNonce || 0) + 1;
      const ping = { nonce: call.pingNonce, sentAt: performance.now() };
      if (sendData(call, { type: 'latency-ping', nonce: ping.nonce })) call.pendingPing = ping;
    }
    if (!call.fileOnly && call.role === 'controller' && video.videoWidth) {
      const inbound = [...stats.values()].find((item) => item.type === 'inbound-rtp' && item.kind === 'video' &&
        item.mid !== call.previewTransceiver?.mid && item.framesDecoded > 0);
      const elapsed = inbound && call.lastVideo && (inbound.timestamp - call.lastVideo.timestamp) / 1000;
      const decoded = elapsed > 0 && (inbound.framesDecoded - call.lastVideo.framesDecoded) / elapsed;
      const previous = call.lastVideo;
      if (inbound) call.lastVideo = inbound;
      const fps = Number.isFinite(inbound?.framesPerSecond) ? inbound.framesPerSecond : decoded;
      $('actual-video').textContent = '实际接收 ' + video.videoWidth + '×' + video.videoHeight +
        (Number.isFinite(fps) && fps >= 0 ? ' · ' + Math.round(fps) + ' fps' : '');
      const cadence = call.frameCadence?.summary(performance.now());
      const samples = inbound?.jitterBufferEmittedCount - previous?.jitterBufferEmittedCount;
      const buffer = inbound?.jitterBufferDelay - previous?.jitterBufferDelay;
      const lines = [];
      if (cadence?.p95 !== undefined) lines.push(`画面提交间隔 p95 ${Math.round(cadence.p95)} ms，最长 ${Math.round(cadence.maximum)} ms`);
      if (cadence?.sinceLastFrame >= 150) lines.push(`距上次画面提交 ${Math.round(cadence.sinceLastFrame)} ms`);
      if (inbound?.id === previous?.id && samples > 0 && Number.isFinite(buffer) && buffer >= 0) {
        lines.push(`接收缓冲 ${Math.round(buffer * 1000 / samples)} ms`);
      }
      $('presented-video').textContent = lines.join(' · ');
      $('presented-video').hidden = lines.length === 0;
    }
  } catch { /* Session may have closed between sampling and display. */ }
}

function showHostVideo(text) {
  const view = $('host-video');
  view.textContent = text ? '被控端 · ' + text : '';
  view.hidden = !text;
}

function iceDiagnosticContext(call, generation = call.restartCount) {
  const reference = /^[0-9a-f]{12}$/.test(call.diagnosticId) ? `会话对照码 · ${call.diagnosticId}\n` : '';
  return `${reference}ICE 轮次 · ${generation}`;
}

function noteDirectCandidate(call, side, line) {
  const announced = call.announcedCandidates?.[side];
  if (!announced || announced.size >= 128) return;
  const fields = line.trim().split(/\s+/, 9);
  if (fields[2]?.toLowerCase() !== 'udp' || fields[6] !== 'typ' || !directIceCandidateTypes.has(fields[7])) return;
  const address = classifyIceAddress(fields[4]);
  if (address?.scope === 'special') return;
  announced.set(`${fields[4]}|${fields[5]}|${fields[7]}`, address?.family ?? 'unknown');
}

function noteDescriptionCandidates(call, side, sdp) {
  for (const [, candidate] of sdp.matchAll(/^a=(candidate:[^\r\n]+)/gm)) noteDirectCandidate(call, side, candidate);
  if (side === 'remote') call.remoteIceGathered = /^a=end-of-candidates\r?$/m.test(sdp);
}

function describeAnnouncedCandidates(call) {
  return Object.entries(call.announcedCandidates).map(([side, candidates]) => {
    const counts = { ipv4: 0, ipv6: 0, unknown: 0 };
    for (const family of candidates.values()) counts[family]++;
    return `${side === 'local' ? '本机' : '对端'}已发现 UDP 候选 · IPv4 ${counts.ipv4} · IPv6 ${counts.ipv6} · 地址族未知 ${counts.unknown}`;
  }).join('\n');
}

function showIceDiagnostics(call, summary) {
  const info = $('ice-probe-info');
  info.textContent = iceDiagnosticContext(call);
  info.hidden = false;
  $('ice-current').textContent = summary ? describeIceSummary(summary) : '等待 ICE 候选统计';
  const view = $('ice-previous');
  const previous = call.previousIceDiagnostics;
  view.textContent = previous ? `${iceDiagnosticContext(call, previous.generation)} · 重新协商前\n${describeIceSummary(previous.summary)}` : '';
  view.hidden = !previous;
}

function updateIceDiagnostics(call, stats, pair) {
  const summary = summarizeIceStats(stats, pair);
  if (summary) call.lastIceDiagnostics = { generation: call.restartCount, summary };
  call.icePhaseStats = stats;
  call.icePhaseGeneration = call.restartCount;
  const selected = selectedIcePair(stats, true);
  if (call.descriptionApplied && selected?.type === 'candidate-pair' && selected.state === 'succeeded' &&
      selected.id !== call.previousIcePairId) call.lastIcePairId = selected.id;
  const latest = call.lastIceDiagnostics;
  showIceDiagnostics(call, latest?.generation === call.restartCount ? latest.summary : summary);
}

function currentIcePhase(call) {
  const stats = call.icePhaseGeneration === call.restartCount ? call.icePhaseStats : undefined;
  const channel = call.fileOnly ? call.fileChannel : call.channel;
  return observeIcePhase({
    stats, descriptionApplied: call.descriptionApplied === true, iceState: call.rtc.iceConnectionState,
    channelState: channel?.readyState, sctpState: call.rtc.sctp?.state, fileOnly: call.fileOnly,
    localCandidates: call.announcedCandidates.local.size, remoteCandidates: call.announcedCandidates.remote.size,
    localGathered: call.rtc.iceGatheringState === 'complete', remoteGathered: call.remoteIceGathered,
    previousPairId: call.previousIcePairId
  });
}

function resetIcePhase(call) {
  call.descriptionApplied = false;
  call.previousIcePairId = call.lastIcePairId;
  call.remoteIceGathered = false;
  call.icePhaseStats = undefined;
}

async function captureIceDiagnostics(call) {
  const generation = call.restartCount;
  try {
    const stats = await call.rtc.getStats();
    if (call === current && generation === call.restartCount) {
      updateIceDiagnostics(call, stats, selectedIcePair(stats, true) ?? null);
    }
  } catch { /* Stats may be unavailable as the connection closes. */ }
}

async function capturePreviousIceDiagnostics(call) {
  const generation = call.restartCount;
  try {
    const stats = await call.rtc.getStats();
    if (call !== current || generation !== call.restartCount) return;
    const pair = selectedIcePair(stats, true) ?? null;
    const summary = summarizeIceStats(stats, pair);
    if (summary) {
      call.previousIceDiagnostics = { generation, summary };
      showIceDiagnostics(call);
    }
  } catch { /* Stats may be unavailable as the connection recovers. */ }
}

function showLastIceDiagnostics(call, reason) {
  const panel = $('last-ice-diagnostics');
  panel.open = false;
  panel.hidden = !call;
  $('last-ice-reason').textContent = call ? `${reason}\n${iceDiagnosticContext(call)}\n${describeIcePhase(currentIcePhase(call))}` : '';
  const latest = call?.lastIceDiagnostics;
  const latestForGeneration = latest?.generation === call?.restartCount ? latest : undefined;
  $('last-ice-current').textContent = latestForGeneration ? describeIceSummary(latestForGeneration.summary) :
    call ? `${describeAnnouncedCandidates(call)}\n未取得本轮 ICE 候选对统计。` : '';
  const previous = [call?.previousIceDiagnostics, latest].find((sample) => sample && sample.generation !== call.restartCount);
  $('last-ice-previous').textContent = previous ?
    `${iceDiagnosticContext(call, previous.generation)} · 重新协商前\n${describeIceSummary(previous.summary)}` : '';
  $('last-ice-previous').hidden = !previous;
}

async function retainLastIceDiagnostics(call, reason) {
  let deadline;
  try {
    await Promise.race([
      captureIceDiagnostics(call),
      new Promise((resolve) => { deadline = setTimeout(resolve, 180); })
    ]);
    if (current === call && !call.localCloseRequested) showLastIceDiagnostics(call, reason);
  } finally {
    clearTimeout(deadline);
  }
}

function destroyCall(id, message) {
  const call = calls.get(id);
  if (!call) return;
  calls.delete(id);
  try {
    disposeCall(call);
  } finally {
    try { call.rtc.close(); } finally { finishCallView(call, message); }
  }
}

function disposeCall(call) {
  clearTimeout(call.privacyRequest);
  call.cursorOverlay?.close();
  call.cursorOverlay = undefined;
  closeHostNativeCapture(call);
  stopHostHdrMedia(call, false);
  stopNativeViewer(call, false);
  closeVideoCadence(call);
  call.pointerMotion?.clear();
  call.androidShareAudio?.close();
  syncTcpMapSession(call, true);
  if (call.tcpMap) clearInterval(call.tcpMap.leaseTimer);
  syncDiskMountSession(call, true);
  if (call.diskMount) clearInterval(call.diskMount.leaseTimer);
  syncGamepadSession(call, true);
  if (call.gamepadState) clearInterval(call.gamepadState.leaseTimer);
  refreshRemoteFolderRoute(call, true);
  remoteFolderBrowser?.close(call);
  stopHostAnnotation(call);
  revokeHostPreviewInput(call, false);
  if (current === call && call.role === 'controller') {
    clearTimeout(call.windowsSignInPending);
    closeWindowsSignInDialog();
    $('windows-sign-in').hidden = true;
    if (powerDialog?.call === call) closePowerDialog();
    clearPendingPower(call);
    clearPreviewControllerBinding(call);
    closeAllPreviewWindows();
  }
  stopViewerAnnotation(call, true);
  call.remoteApps?.close();
  call.keyboard?.clear();
  if (keyboardEditor?.call === call) closeKeyboardEditor();
  clearTimeout(call.directRestartTimer);
  clearTimeout(call.deadline);
  clearTimeout(call.offerTimeout);
  clearTimeout(call.fileChannelTimeout);
  clearTimeout(call.displaySwitch?.timeout);
  clearTimeout(call.screenModePending?.timeout);
  for (const slot of call.previewSlots || []) clearTimeout(slot.request?.timeout);
  call.imageClipboard?.reset();
  if (call.displaySwitch?.frame !== undefined) video.cancelVideoFrameCallback(call.displaySwitch.frame);
  if (call.screenModePending?.frame !== undefined) video.cancelVideoFrameCallback(call.screenModePending.frame);
  call.cancelCapture?.();
  call.cancelCaptureFrame?.();
  clearTimeout(call.qualityControl?.timeout);
  call.qualityControl?.requests.cancel();
  clearTimeout(call.fastPathTimer);
  clearInterval(call.statsTimer);
  call.files?.close();
  call.lockedMedia?.close();
  for (const track of call.local?.getTracks() || []) track.stop();
  for (const slot of call.previewSlots || []) slot.transceiver?.sender?.track?.stop();
}

function finishCallView(call, message) {
  if (currentFileCall === call) {
    currentFileCall = undefined;
    $('parallel-file-bar').hidden = true;
    $('parallel-file-status').textContent = '';
    if (message) notice(message);
    return;
  }
  if (current !== call) return;
  current = undefined;
  sessionSection.hidden = true;
  if (call.mini) {
    document.body.classList.remove('session-mini');
    $('mini-controls').hidden = true;
    video.tabIndex = 0;
  }
  window.dispatchEvent(new Event('remote-session-ended'));
  clearTimeout(call.outputMuteRequest?.timer);
  outputMuteStatus();
  renderOutputMute(current);
  updateHost();
  if (document.pointerLockElement) try { document.exitPointerLock(); } catch {}
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  $('win-floating-ball').hidden = true;
  $('win-ball-menu').hidden = true;
  $('display-tabs').hidden = true;
  $('session-virtual-displays').hidden = true;
  $('session-tcp-mappings').hidden = true;
  $('session-disk-mount').hidden = true;
  video.srcObject = null;
  call.directPathVerified = false;
  refreshPreview(call);
  $('preview-display-wrap').hidden = true;
  $('path-timing').hidden = true;
  refreshViewingMode();
  renderDevices();
  if (message) notice(message);
}

async function disconnectForegroundCall() {
  const call = current;
  if (!call) return;
  call.localCloseRequested = true;
  const closing = api.close(call.id);
  try {
    destroyCall(call.id, '已断开连接。');
  } finally {
    await closing;
  }
}

function clearReconnectingCall(id) {
  if (!reconnectingCall || (id && reconnectingCall.id !== id)) return undefined;
  const previous = reconnectingCall;
  reconnectingCall = undefined;
  $('connection-recovery').hidden = true;
  return previous;
}

async function flushIncoming(call) {
  for (const candidate of call.incoming.splice(0)) {
    try { await call.rtc.addIceCandidate(candidate); } catch { /* Stale ICE generation. */ }
  }
}

async function publish(call, kind, sdp, restart = false) {
  if (!isActiveCall(call)) return false;
  const cursorOverlay = kind === 'offer' ? Boolean(call.mainVideoTransceiver) :
    Boolean(call.hostCursorChannel);
  const initialQualityApplied = kind === 'answer' && !restart
    ? startupVideoQuality(call.lastQuality, { allowHdr: true }) : undefined;
  const sent = await api.signal(call.id, kind, { sdp, restart, cursorOverlay,
    initialQualityApplied,
    startupCaptureToken: initialQualityApplied && call.nativeCapture?.track === call.videoSender?.track
      ? call.nativeCapture?.token : undefined,
    turn: restart && kind === 'offer' ? call.usingRelay === true : undefined });
  if (!sent) throw Error('信令服务暂时无法发送连接请求。');
  noteDescriptionCandidates(call, 'local', sdp);
  call.canSendCandidates = true;
  for (const candidate of call.outgoing.splice(0)) await api.signal(call.id, 'candidate', { candidate });
  return sent;
}

const maxRestarts = 3;
const repeatRestartInterval = 8_000;
const repeatRestartWindow = 35_000;
const repeatRestartMaxDelay = repeatRestartWindow - 3 * repeatRestartInterval;

function directRestartDelay(call, now) {
  if (!call.repeatDirectRestart) return 1000;
  const starts = call.restartStarts;
  while (starts.length && now - starts[0] >= repeatRestartWindow) starts.shift();
  const earliestByInterval = starts.length ? starts.at(-1) + repeatRestartInterval : now;
  const earliestByWindow = starts.length >= 4 ? starts[0] + repeatRestartWindow : now;
  return Math.max(1000, earliestByInterval - now, earliestByWindow - now);
}

async function localOffer(call, restart) {
  call.canSendCandidates = false;
  call.outgoing = [];
  if (restart) {
    call.restartInProgress = true;
    call.androidShareAudio?.refresh();
    clearOutputMuteRoute(call);
    syncTcpMapSession(call, true);
    syncDiskMountSession(call, true);
    clearPendingPower(call);
    stopViewerAnnotation(call, true);
    clearPreviewControllerBinding(call);
    if (call.previewSupported) refreshPreviewWindow(call);
    if (call.miniRoute) invalidateMiniRoute(call);
    call.remoteApps?.refresh(true);
    pauseControllerQuality(call);
    refreshScreenModes(call);
    call.keyboard?.clear();
    call.imageClipboard?.refresh();
    call.files?.refreshFolder();
    refreshRemoteFolderRoute(call, true);
    call.restartCount++;
    resetIcePhase(call);
    call.announcedCandidates?.local.clear();
    call.announcedCandidates?.remote.clear();
    call.remoteSet = false;
    call.incoming = [];
  }
  const offer = await call.rtc.createOffer({ iceRestart: restart });
  const qualityPrefs = call.qualityControl?.saved || {};
  await call.rtc.setLocalDescription(call.dataOnly ? offer : {
    type: offer.type,
    sdp: tuneVideoSdp(offer.sdp, 4000, {
      chroma444: qualityPrefs.chroma444 === true,
      disableH265: disableControllerH265
    })
  });
  await publish(call, 'offer', call.rtc.localDescription.sdp, restart);
}

async function localAnswer(call, sdp, restart) {
  call.canSendCandidates = false;
  call.outgoing = [];
  const preferredProfiles = call.preferredProfiles;
  if (preferredProfiles?.length) sdp = tuneVideoSdp(sdp, 0, { preferredProfiles });
  await call.rtc.setRemoteDescription({ type: 'offer', sdp });
  call.remoteSet = true;
  await flushIncoming(call);
  const answer = await call.rtc.createAnswer();
  await call.rtc.setLocalDescription(call.dataOnly ? answer : {
    type: answer.type,
    sdp: tuneVideoSdp(answer.sdp, 4000, { preferredProfiles })
  });
  await publish(call, 'answer', call.rtc.localDescription.sdp, restart);
  call.descriptionApplied = true;
  call.inputRestartPending = false;
}

function finishRecovery(call) {
  clearTimeout(call.directRestartTimer);
  clearTimeout(call.deadline);
  call.directRestartTimer = undefined;
  call.deadline = undefined;
  call.directRestartAttempted = false;
  call.connectedOnce = true;
  if (call.fileOnly || call.tcpOnly) {
    call.files?.refresh();
    if (!call.establishedReported && !call.fileChannelTimeout) {
      call.fileChannelTimeout = setTimeout(() => {
        if (current !== call || call.establishedReported) return;
        call.closeMessage = call.tcpOnly ? '端口映射通道未能打开，请重新连接。' : '文件通道未能打开，请重新连接。';
        call.directFailureReason = call.closeMessage;
        api.close(call.id).catch(() => { if (current === call) notice(call.closeMessage); });
      }, 10000);
    }
  }
  reportEstablished(call);
  if (call.tcpOnly) syncTcpMapSession(call);
  if (call.resetRemoteInput && sendData(call, { type: 'release' })) call.resetRemoteInput = false;
  $('session-meta').textContent = call.tcpOnly ? '独立端口映射已就绪（无桌面画面）' : '已连接';
}

function reportEstablished(call) {
  const channel = call.fileOnly ? call.fileChannel : call.tcpOnly ? call.tcpMapChannel : call.channel;
  if (call.establishedReported || !routeAllowed(call) || !call.connectedOnce || channel?.readyState !== 'open' ||
      (call.fileOnly && !isFileOnly(call.permissions)) || (call.tcpOnly && !isTcpOnly(call.permissions))) return;
  clearTimeout(call.fileChannelTimeout);
  call.establishedReported = true;
  api.established(call.id).then((confirmed) => {
    if (confirmed && call.role === 'host' && current === call) {
      call.hostEstablishedConfirmed = true;
      const pending = call.pendingHdrEvent;
      call.pendingHdrEvent = undefined;
      if (pending && call.restartCount === 0) sendHostHdrEvent(call, pending);
    }
  }).catch(() => {});
  if (call.tcpOnly) syncTcpMapSession(call);
}

async function switchToRelay(call) {
  const server = await api.turn(call.id);
  if (!isActiveCall(call)) return false;
  if (call.role === 'controller' && routeAllowed(call)) return false;
  if (!server) throw Error('信令服务器未提供可用的 TURN 中继。');
  call.rtc.setConfiguration({ ...iceConfiguration(), iceServers: [server], iceTransportPolicy: 'relay' });
  call.usingRelay = true;
  call.videoRelay = server;
  call.directPathVerified = false;
  return true;
}

function failConnection(call, message) {
  call.closeMessage = message;
  call.directFailureReason = message;
  void (call.role === 'controller' ? api.reportControllerFailure(call.id, 'direct-unavailable') : api.close(call.id)).catch(() => {});
  notice(message);
}

async function tryRelayFallback(call) {
  if (!call.relayFallback || call.usingRelay || call.relayAttempted || call.restartInProgress) return false;
  call.relayAttempted = true;
  $('session-meta').textContent = 'UDP 直连失败，正在尝试服务器中继';
  try {
    if (await switchToRelay(call)) {
      armRecoveryDeadline(call, directTimeout);
      await localOffer(call, true);
    }
  } catch {
    if (current === call) failConnection(call, '未能建立服务器中继，请检查 TURN 配置后重试。');
  }
  return true;
}

function armRecoveryDeadline(call, timeout) {
  if (call.deadline) return;
  const hostGrace = call.role === 'host' && call.relayFallback && !call.usingRelay ? 18000 : 0;
  call.deadline = setTimeout(async () => {
    call.deadline = undefined;
    if (current === call && (call.rtc.connectionState !== 'connected' || call.restartInProgress || !routeAllowed(call))) {
      if (call.role === 'controller' && await tryRelayFallback(call)) return;
      failConnection(call, call.usingRelay ? '服务器中继连接超时。' : directFailure);
    }
  }, timeout + hostGrace);
}

function scheduleDirectRestart(call) {
  if (call.role !== 'controller' || !call.connectedOnce || !call.directRestart || call.directRestartAttempted ||
      call.directRestartTimer || call.restartInProgress || (!call.repeatDirectRestart && call.restartCount >= maxRestarts)) return 0;
  const delay = directRestartDelay(call, performance.now());
  const timer = setTimeout(async () => {
    try {
      if (call !== current || call.directRestartTimer !== timer || call.rtc.connectionState === 'connected' || call.restartInProgress) return;
      call.directRestartAttempted = true;
      $('session-meta').textContent = '正在恢复直连';
      await capturePreviousIceDiagnostics(call);
      if (call !== current || call.directRestartTimer !== timer || call.rtc.connectionState === 'connected') return;
      if (call.repeatDirectRestart) call.restartStarts.push(performance.now());
      await localOffer(call, true);
    } catch {
      if (call.restartInProgress && current === call) await api.close(call.id).catch(() => {});
    } finally {
      if (call.directRestartTimer === timer) call.directRestartTimer = undefined;
    }
  }, delay);
  call.directRestartTimer = timer;
  return delay;
}

async function acquireCapture(call, withAudio = true, display, purpose) {
  return new Promise((resolve, reject) => {
    let expired = false;
    let refreshed = false;
    const cancel = (error) => {
      expired = true;
      clearTimeout(deadline);
      window.removeEventListener('remote-capture-approved', capture);
      call.cancelCapture = undefined;
      reject(error || Error('屏幕采集已取消。'));
    };
    const deadline = setTimeout(() => cancel(Error('屏幕采集未启动。')), 8000);
    call.cancelCapture = cancel;

    async function capture() {
      try {
        const stream = await navigator.mediaDevices.getDisplayMedia({
          video: purpose === 'preview'
            ? { width: { ideal: 1280, max: 1280 }, height: { ideal: 720, max: 720 }, frameRate: { ideal: 24, max: 24 } }
            : { width: { ideal: 2560, max: 3840 }, height: { ideal: 1600, max: 2160 }, frameRate: { ideal: 60, max: 144 } },
          audio: withAudio ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false
        });
        if (expired) {
          for (const track of stream.getTracks()) track.stop();
        } else {
          clearTimeout(deadline);
          call.cancelCapture = undefined;
          resolve(stream);
        }
      } catch (error) {
        if (expired) return;
        if (!refreshed && current === call && !display && !purpose && !call.hostSecureDesktop &&
            (error.name === 'NotReadableError' || error.name === 'NotFoundError')) {
          refreshed = true;
          request();
        } else cancel(error);
      }
    }

    function request() {
      window.addEventListener('remote-capture-approved', capture, { once: true });
      api.requestCapture(call.id, display, purpose, refreshed).catch((error) => {
        if (call.cancelCapture === cancel) cancel(error);
      });
    }
    request();
  });
}

async function waitForCaptureFrame(call, track, timeout = 2500) {
  const probe = track.clone();
  let reader;
  let timer;
  try {
    reader = new MediaStreamTrackProcessor({ track: probe, maxBufferSize: 1 }).readable.getReader();
    const deadline = new Promise((_, reject) => {
      call.cancelCaptureFrame = () => reject(Error('已停止等待新显示器画面。'));
      timer = setTimeout(call.cancelCaptureFrame, timeout);
    });
    const { value: frame } = await Promise.race([reader.read(), deadline]);
    if (!frame) throw Error('新显示器未提供画面。');
    frame.close();
  } finally {
    clearTimeout(timer);
    call.cancelCaptureFrame = undefined;
    if (reader) void reader.cancel().catch(() => {});
    probe.stop();
  }
}

async function startController(peer, pin, requested, selectedAudioMode, quickView = false) {
  clearDeviceShortcut();
  const { id, directOnly, diagnosticId, audioMode } = await api.open({ peer: peer.id, pin, permissions: requested, audioMode: selectedAudioMode, quickView });
  clearReconnectingCall();
  await startControllerCall(id, peer.id, requested, directOnly, diagnosticId, audioMode);
}

function clearDeviceShortcut() {
  clearTimeout(deviceShortcutTimeout);
  pendingDeviceShortcut = undefined;
  $('device-shortcut-wait').hidden = true;
}

async function takeDeviceShortcut() {
  if (!profile) return;
  const target = await api.takeDeviceShortcut();
  if (!target) return;
  if (!profile?.name || target.origin !== profile.origin) {
    clearDeviceShortcut();
    notice('该快捷方式与当前登记的服务器不匹配。');
    return;
  }
  if (current || reconnectingCall) {
    notice('请结束现有会话后再使用设备快捷方式。');
    return;
  }
  clearDeviceShortcut();
  pendingDeviceShortcut = target;
  $('device-shortcut-wait').hidden = false;
  deviceShortcutTimeout = setTimeout(() => {
    if (pendingDeviceShortcut !== target) return;
    clearDeviceShortcut();
    notice('等待服务器设备列表超时，请检查网络后重试。');
  }, 15_000);
  notice('');
  if (profile.ready) await api.list();
}

async function connectDeviceShortcut() {
  const target = pendingDeviceShortcut;
  if (!target || !profile?.ready) return;
  clearDeviceShortcut();
  if (current || reconnectingCall) {
    notice('请结束现有会话后再使用设备快捷方式。');
    return;
  }
  const device = devices.find(({ id }) => id === target.peer);
  if (target.origin !== profile.origin || !device?.remembered || !device.permissions?.includes('view')) {
    notice('该设备的快捷连接授权已失效，请在设备列表重新配对。');
    return;
  }
  if (!device.online) {
    notice('该设备离线，请开启设备后重试。');
    return;
  }
  await startController(device, '', device.permissions);
}

async function startControllerCall(id, peer, requested, directOnly, diagnosticId, audioMode, preferences) {
  clearDeviceShortcut();
  try {
    $('peer-pin').value = '';
    $('pair-form').hidden = true;
    pendingPeer = undefined;
    const call = createCall(id, 'controller', peer, requested, directOnly, diagnosticId);
    call.audioMode = audioMode;
    const [saved, keyMapping] = await Promise.all([
      call.dataOnly ? null : api.sessionVideoQuality({ id }).catch(() => null),
      requested.includes('input') ? api.keyMapping({ peer, origin: profile.origin }) : null
    ]);
    if (!isActiveCall(call)) return;
    if (!call.dataOnly) {
      call.qualityControl = { saved: verifiedQualityPreference(saved), requests: makeQualityRequests() };
      showQualitySelection(call, call.qualityControl.saved || autoQuality, call.qualityControl.saved);
    }
    if (requested.includes('input')) {
      call.pointerMotion = createPointerMotion({
        canSend: () => controllerPointerReady(call),
        send: (event, force) => (force || call.channel?.bufferedAmount <= pointerBufferLimit) && sendInput(event),
        motionChannel: () => call.pointerMotionChannel,
        release: releaseInput,
      });
      call.keyboard = makePhysicalKeyboard(
        (code, down) => current === call && sendInput({ type: 'key', code, down }),
        () => { if (current === call) releaseInput(); }
      );
      call.previewKeyboard = makePhysicalKeyboard(
        (code, down) => sendPreviewControllerInput(call.previewInputOwner, { type: 'key', code, down }),
        () => { if (current === call) releaseInput(); }
      );
      call.keyboard.configure(keyMapping);
      call.previewKeyboard.configure(keyMapping);
    }
    if (preferences) {
      if (!call.dataOnly) {
        if (preferences.viewOnlyOverride) setViewingMode(call, true);
        video.muted = preferences.muted;
        $('toggle-mute').textContent = video.muted ? '取消静音' : '静音';
      }
      $('session-meta').textContent = call.fileOnly ? '正在恢复文件传输连接' : call.tcpOnly ? '正在恢复独立端口映射连接' : '正在恢复远程连接';
    }
    if (call.tcpOnly) {
      adoptChannel(call, call.rtc.createDataChannel('tcp-map-v1', { ordered: true }));
    } else if (!call.fileOnly) {
      call.mainVideoTransceiver = call.rtc.addTransceiver('video', { direction: 'recvonly' });
      preferHardwareVideoCodecs(call.mainVideoTransceiver, 'recv');
      if (audioMode !== 'silent') call.audioTransceiver = call.rtc.addTransceiver('audio', { direction: 'recvonly' });
      $('toggle-mute').hidden = audioMode === 'silent';
      call.previewSlots = [];
      for (let index = 0; index < maxPreviewSlots; index++) {
        const transceiver = call.rtc.addTransceiver('video', { direction: 'recvonly' });
        preferHardwareVideoCodecs(transceiver, 'recv');
        call.previewSlots.push({ index, transceiver, supported: false, displayId: '', media: null, request: null, inputBinding: null, autoDetach: false });
      }
      call.previewTransceiver = call.previewSlots[0].transceiver;
      adoptChannel(call, call.rtc.createDataChannel('input', { ordered: true }));
      if (requested.includes('input')) {
        adoptChannel(call, call.rtc.createDataChannel('tcp-map-v1', { ordered: true }));
        if (requested.includes('files')) {
          adoptChannel(call, call.rtc.createDataChannel('disk-mount-v1', { ordered: true }));
        }
      }
      if (requested.includes('clipboard')) {
        adoptChannel(call, call.rtc.createDataChannel('clipboard-images', { ordered: true }));
      }
    }
    if (requested.includes('files')) adoptChannel(call, call.rtc.createDataChannel('files', { ordered: true }));
    call.offerTimeout = setTimeout(() => {
      if (current === call && !call.initialAnswer) {
        const message = call.fileOnly ? '对端未回应文件传输。请确认对端在线并更新 Windows 客户端。' :
          call.tcpOnly ? '对端未回应独立端口映射。请确认对端在线并已长期授权操控。' :
          '被控电脑尚未确认连接，请核对配对码和被控状态。';
        call.closeMessage = message;
        call.directFailureReason = message;
        api.reportControllerFailure(id, 'no-answer').catch(() => { if (current === call) notice(message); });
      }
    }, call.dataOnly ? 12000 : 65000);
    await localOffer(call, false);
  } catch (error) {
    await api.reportControllerFailure(id, 'initialization').catch(() => api.close(id));
    throw error;
  }
}

function createLockedMedia(withAudio) {
  const canvas = document.createElement('canvas');
  canvas.width = 1280;
  canvas.height = 720;
  const graphics = canvas.getContext('2d');
  const draw = () => {
    graphics.fillStyle = '#111827';
    graphics.fillRect(0, 0, canvas.width, canvas.height);
    graphics.fillStyle = '#fff';
    graphics.textAlign = 'center';
    graphics.font = '32px sans-serif';
    graphics.fillText('Windows 已锁定', canvas.width / 2, 345);
    graphics.font = '23px sans-serif';
    graphics.fillText('解锁后自动恢复远程桌面', canvas.width / 2, 392);
  };
  draw();
  const stream = canvas.captureStream(2);
  let audio;
  if (withAudio) {
    try {
      audio = new AudioContext();
      const silence = audio.createMediaStreamDestination();
      const source = audio.createConstantSource();
      source.offset.value = 0;
      source.connect(silence);
      source.start();
      stream.addTrack(silence.stream.getAudioTracks()[0]);
    } catch (error) {
      for (const track of stream.getTracks()) track.stop();
      if (audio) void audio.close().catch(() => {});
      throw error;
    }
  }
  const timer = setInterval(draw, 500);
  return { stream, close() {
    clearInterval(timer);
    for (const track of stream.getTracks()) track.stop();
    if (audio) void audio.close().catch(() => {});
  } };
}

function watchHostAudioTrack(call, track) {
  call.hostAudioTrack = track;
  for (const event of ['ended', 'mute', 'unmute']) {
    track?.addEventListener(event, () => void refreshHostOutputMute(call));
  }
}

async function resumeLockedCapture(call) {
  const lockedMedia = call.lockedMedia;
  if (current !== call || !lockedMedia || call.hostSecureDesktop || !call.descriptionApplied ||
      call.installingLockedMedia || call.resumingLockedCapture) return;
  call.resumingLockedCapture = true;
  const revision = call.desktopRevision;
  const available = () => current === call && !call.hostSecureDesktop && call.desktopRevision === revision;
  let replacement;
  try {
    replacement = await acquireCapture(call, Boolean(call.audioSender));
    if (!available()) return;
    const videoTrack = replacement.getVideoTracks()[0];
    if (!videoTrack || videoTrack.readyState !== 'live') throw Error('Windows 未提供桌面画面。');
    const audioTrack = replacement.getAudioTracks()[0];
    videoTrack.contentHint = 'motion';
    for (const track of replacement.getTracks()) track.enabled = false;
    await call.videoSender.replaceTrack(videoTrack);
    if (call.audioSender) await call.audioSender.replaceTrack(audioTrack ?? null);
    if (!available()) {
      if (current === call) {
        await call.videoSender.replaceTrack(lockedMedia.stream.getVideoTracks()[0]);
        if (call.audioSender) await call.audioSender.replaceTrack(lockedMedia.stream.getAudioTracks()[0]);
      }
      return;
    }
    call.local = replacement;
    replacement = undefined;
    call.lockedMedia = undefined;
    lockedMedia.close();
    watchHostVideoTrack(call, videoTrack);
    watchHostAudioTrack(call, audioTrack);
    for (const track of call.local.getTracks()) track.enabled = true;
    if (call.cursorNegotiated) call.startupNativeTrack = videoTrack;
    sendData(call, { type: 'secure-desktop-state', locked: false });
    sendHostDisplays(call);
    syncHostCursor(call);
    void setHostEncoding(call, call.lastQuality || autoQuality).catch(() => {});
  } catch (error) {
    if (available()) {
      notice('Windows 已解锁，桌面采集未能恢复。' + errorMessage(error));
      await api.close(call.id).catch(() => {});
    }
  } finally {
    for (const track of replacement?.getTracks() || []) track.stop();
    call.resumingLockedCapture = false;
    if (current === call && call.lockedMedia && !call.hostSecureDesktop && call.desktopRevision !== revision) {
      void resumeLockedCapture(call);
    }
  }
}

async function showLockedMedia(call) {
  const oldStream = call.local;
  if (!oldStream || call.lockedMedia || !call.videoSender || current !== call) return;
  for (const track of oldStream.getTracks()) track.enabled = false;
  if (call.videoSender.track) call.videoSender.track.enabled = false;
  if (call.audioSender?.track) call.audioSender.track.enabled = false;
  call.installingLockedMedia = true;
  try {
    const media = createLockedMedia(Boolean(call.audioSender));
    call.lockedMedia = media;
    await call.videoSender.replaceTrack(media.stream.getVideoTracks()[0]);
    if (call.audioSender) await call.audioSender.replaceTrack(media.stream.getAudioTracks()[0]);
    if (current !== call) return;
    call.local = media.stream;
    call.startupNativeTrack = undefined;
    watchHostAudioTrack(call, undefined);
    for (const track of oldStream.getTracks()) track.stop();
    await closeHostNativeCapture(call);
  } catch (error) {
    if (current === call) await api.close(call.id).catch(() => {});
  } finally {
    call.installingLockedMedia = false;
    if (current === call && !call.hostSecureDesktop) void resumeLockedCapture(call);
  }
}

// A cold login has no prepared texture. Negotiate immediately and use the first
// working video source. The browser stream still supplies loopback audio.
async function firstDesktopSource(call, browser, gpu) {
  const fallback = { browser: true };
  const winner = await Promise.race([
    gpu.catch(() => undefined),
    browser.then(() => fallback, () => undefined)
  ]);
  if (winner === fallback) {
    void gpu.then(capture => {
      if (capture && call.nativeCapture === capture) return closeHostNativeCapture(call);
    }).catch(() => {});
    return;
  }
  const capture = winner ?? await gpu.catch(() => undefined);
  if (!capture || capture.failed || capture.track.readyState !== 'live') {
    if (capture && call.nativeCapture === capture) await closeHostNativeCapture(call);
    return;
  }
  return capture;
}

async function attachStartupCapture(call, wantsAudio, deferredQuality, capture) {
  const revision = call.desktopRevision;
  const stream = await (capture ?? acquireCapture(call, wantsAudio));
  const valid = () => current === call && !call.hostSecureDesktop && call.desktopRevision === revision;
  if (!valid()) {
    for (const track of stream.getTracks()) track.stop();
    throw Error('启动采集时桌面已切换。');
  }
  call.local = stream;
  const [video] = stream.getVideoTracks();
  const [audio] = stream.getAudioTracks();
  if (!video || video.readyState !== 'live') throw Error('屏幕采集未启动。');
  video.contentHint = 'motion';
  if (deferredQuality) {
    const applied = await setHostEncoding(call, deferredQuality, video).catch(() => false);
    if (!valid()) return;
    if (applied) call.lastQuality = deferredQuality;
  }
  watchHostVideoTrack(call, video);
  watchHostAudioTrack(call, audio);
  await Promise.all([call.videoSender.replaceTrack(video), audio && call.audioSender?.replaceTrack(audio)]);
  if (valid()) void refreshHostOutputMute(call);
}

async function attachStartupAudio(call, capture) {
  const valid = () => current === call && !call.hostSecureDesktop && call.desktopRevision === 0;
  const stream = await capture.catch(() => null);
  if (!stream) {
    if (valid()) notice('系统声音未能启动。');
    return;
  }
  const [audio] = stream.getAudioTracks();
  try {
    if (!valid() || audio?.readyState !== 'live') return;
    await call.audioSender.replaceTrack(audio);
    if (!valid()) return;
    call.local.addTrack(audio);
    watchHostAudioTrack(call, audio);
    void refreshHostOutputMute(call);
  } catch {
    if (valid()) notice('系统声音未能启动。');
  } finally {
    for (const track of stream.getTracks()) if (track !== call.hostAudioTrack) track.stop();
  }
}

async function startHost({ id, peer, sdp, display, permissions, directOnly, separateAudio, audioRequested, cursorOffer,
  initialQuality, initialHdr, diagnosticId, relayFallback, secureDesktop, privacyActive, captureBeforeAnswer, loginId, nativePrepared, coldNative }) {
  clearDeviceShortcut();
  const login = loginId ? takeLogin(loginId) : undefined;
  if (loginId && !login) return api.loginSignal(id, 'expired');
  const call = createCall(id, 'host', peer, permissions, directOnly, diagnosticId, login);
  call.relayFallback = relayFallback === true;
  call.hostSecureDesktop = secureDesktop === true;
  call.desktopRevision = 0;
  noteDescriptionCandidates(call, 'remote', sdp);
  call.displayId = display;
  if (privacyActive) showPrivacyState(call, { enabled: true });
  let startupCapture;
  try {
    if (call.dataOnly) {
      await localAnswer(call, sdp, false);
      if (!call.directPathVerified) armRecoveryDeadline(call, directTimeout);
      return;
    }
    const wantsAudio = audioRequested === true;
    const startupQuality = startupVideoQuality(initialQuality, { allowHdr: Boolean(initialHdr) });
    const preferredProfiles = preferredEncoderProfiles(startupQuality);
    call.preferredProfiles = preferredProfiles;
    // The host has approved this desktop. Overlap the OS picker grant with SDP and ICE.
    const remoteSdp = preferredProfiles.length ? tuneVideoSdp(sdp, 0, { preferredProfiles }) : sdp;
    const remoteDescription = call.rtc.setRemoteDescription({ type: 'offer', sdp: remoteSdp });
    const usePrepared = login && nativePrepared && cursorOffer && !call.hostSecureDesktop;
    if (!call.hostSecureDesktop && (!usePrepared || wantsAudio)) {
      startupCapture = acquireCapture(call, wantsAudio);
      // Capture can fail before the SDP promise settles. Its consumer handles the error.
      startupCapture.catch(() => {});
    }
    await remoteDescription;
    call.remoteSet = true;
    await flushIncoming(call);
    if (current !== call) return;
    if (call.desktopRevision !== 0) throw Error('启动采集时桌面已切换。');
    const transceivers = call.rtc.getTransceivers();
    const [primary, ...extraVideos] = transceivers.filter(({ receiver }) => receiver.track.kind === 'video');
    const audio = transceivers.find(({ receiver }) => receiver.track.kind === 'audio');
    // A prepared desktop can start with a cursorless GPU frame. Reserve loopback audio
    // independently so opening the audio device cannot hold up that first frame.
    let native;
    if (usePrepared && (!wantsAudio || typeof audio?.sender.setStreams === 'function')) {
      native = await openHostNativeCapture(call, undefined);
      if (current !== call) return;
      if (call.desktopRevision !== 0) throw Error('启动采集时桌面已切换。');
    }
    if (!native && !startupCapture && !call.hostSecureDesktop) startupCapture = acquireCapture(call, wantsAudio);
    // HDR startup needs a signed quality acknowledgement. Scaling and presets need capture dimensions.
    const needsDimensions = Boolean(startupQuality?.width || startupQuality?.preset);
    const coldDesktop = coldNative === true && !usePrepared && cursorOffer && !initialHdr && !privacyActive &&
      !call.hostSecureDesktop && typeof api.startNativeCapture === 'function';
    const parallelCapture = !native && (coldDesktop || !captureBeforeAnswer) && !call.hostSecureDesktop && !(needsDimensions && startupQuality.hdr) &&
      typeof primary?.sender.setStreams === 'function' && (!wantsAudio || typeof audio?.sender.setStreams === 'function');
    const deferredQuality = parallelCapture && needsDimensions ? startupQuality : undefined;
    const coldSource = coldDesktop && parallelCapture
      ? firstDesktopSource(call, startupCapture, openHostNativeCapture(call, undefined, true)) : undefined;
    coldSource?.catch(() => {});
    if (parallelCapture) {
      call.startingCapture = true;
      const stream = new MediaStream();
      primary.direction = 'sendonly';
      primary.sender.setStreams(stream);
      call.videoSender = primary.sender;
      preferHardwareVideoCodecs(primary, 'send', { preferredProfiles });
      if (wantsAudio) {
        audio.direction = 'sendonly';
        audio.sender.setStreams(separateAudio ? new MediaStream() : stream);
        call.audioSender = audio.sender;
      }
    } else {
      if (call.hostSecureDesktop) call.lockedMedia = createLockedMedia(wantsAudio);
      const stream = native ? new MediaStream([native.track]) : call.lockedMedia?.stream ?? await startupCapture;
      if (current !== call) return;
      if (call.desktopRevision !== 0) throw Error('启动采集时桌面已切换。');
      call.local = stream;
      if (!call.lockedMedia) watchHostAudioTrack(call, stream.getAudioTracks()[0]);
      if (current !== call) return;
      for (const track of stream.getTracks()) {
        const mediaStream = separateAudio && track.kind === 'audio' ? new MediaStream([track]) : stream;
        const sender = call.rtc.addTrack(track, mediaStream);
        if (track.kind === 'video') {
          track.contentHint = 'motion';
          call.videoSender = sender;
          const transceiver = call.rtc.getTransceivers().find((item) => item.sender === sender);
          preferHardwareVideoCodecs(transceiver, 'send', { preferredProfiles });
          watchHostVideoTrack(call, track);
        } else if (track.kind === 'audio') call.audioSender = sender;
      }
    }
    if (native && wantsAudio) {
      audio.direction = 'sendonly';
      audio.sender.setStreams(separateAudio ? new MediaStream() : call.local);
      call.audioSender = audio.sender;
    }
    if (!call.hostCursorChannel && cursorOffer && typeof api.startNativeCapture === 'function') {
      // Negotiate the overlay with the initial stream, then promote the authorized video track after UDP verification.
      try { setupHostCursor(call); } catch { /* The initial track includes the system cursor. */ }
    }
    const bundle = /^a=group:BUNDLE ([^\r\n]+)/m.exec(sdp)?.[1].split(' ') || [];
    const validPreviews = primary && bundle.includes(primary.mid)
      ? extraVideos.slice(0, maxPreviewSlots).filter((entry) => bundle.includes(entry.mid))
      : [];
    call.previewSlots = validPreviews.map((transceiver, index) => {
      transceiver.direction = 'sendonly';
      preferHardwareVideoCodecs(transceiver, 'send');
      return { index, transceiver, displayId: '', input: undefined };
    });
    call.previewTransceiver = call.previewSlots[0]?.transceiver;
    call.canSendCandidates = false;
    const answer = await call.rtc.createAnswer();
    // Some WebRTC senders expose their encoding parameters only after the local answer is set.
    if (startupQuality && !deferredQuality) await setHostEncoding(call, startupQuality).catch(() => {});
    if (current !== call) return;
    await call.rtc.setLocalDescription({ type: answer.type, sdp: tuneVideoSdp(answer.sdp, 4000, { preferredProfiles }) });
    await configureStartupQuality(call, deferredQuality ? undefined : startupQuality);
    if (current !== call) return;
    // The answer carries stream IDs only. ICE and DTLS can run while the first screen track opens.
    if (call.desktopRevision !== 0) throw Error('启动采集时桌面已切换。');
    const publishAnswer = publish(call, 'answer', call.rtc.localDescription.sdp).then((sent) => {
      if (current === call && sent.initialQualityApplied && startupQuality?.hdr) {
        void beginHostHdrMedia(call, initialHdr, true);
      }
      return sent;
    });
    const [sent] = await Promise.all([
      publishAnswer,
      parallelCapture && (async () => {
        if (coldSource) native = await coldSource;
        if (current !== call || call.hostSecureDesktop || call.desktopRevision !== 0) return;
        const source = native ? new MediaStream([native.track]) : startupCapture;
        await attachStartupCapture(call, wantsAudio, deferredQuality, source);
      })()
    ]);
    if (current !== call) return;
    call.startingCapture = false;
    if (call.startupQualityRequest && routeAllowed(call) && !call.hostSecureDesktop) {
      void applyHostQuality(call, call.startupQualityRequest);
    }
    call.startupQualityRequest = undefined;
    call.cursorNegotiated = sent.cursorOverlay === true;
    if (call.cursorNegotiated && !native) call.startupNativeTrack = call.videoSender?.track;
    call.descriptionApplied = true;
    if (native && wantsAudio) {
      void attachStartupAudio(call, startupCapture);
      startupCapture = undefined;
    }
    if (native && (!call.cursorNegotiated || native.failed || call.hostCursorChannel.readyState === 'closed')) {
      void restoreHostVideo(call);
    }
    if (login) void showPath(call);
    sendHostDisplays(call);
    syncHostCursor(call);
    if (call.lockedMedia && !call.hostSecureDesktop) void resumeLockedCapture(call);
    if (!call.directPathVerified) armRecoveryDeadline(call, directTimeout);
  } catch (error) {
    if (current === call) {
      call.cancelCapture?.();
      await api.close(id);
      notice((call.fileOnly ? '无法建立文件传输会话。' : call.tcpOnly ? '无法建立独立端口映射会话。' : '无法共享选定显示器。') + errorMessage(error));
    }
  } finally {
    // A rejected offer or a desktop change can race a successful capture grant.
    if (startupCapture) {
      void startupCapture.then((stream) => {
        if (call.local !== stream) for (const track of stream.getTracks()) track.stop();
      }, () => {});
    }
  }
}

const events = {
  'client-lock-state': (state) => {
    clientLockRevision++;
    setClientLockState(state);
  },
  online: async () => {
    if (!profile?.name) await fetchProfile();
    profile.ready = true;
    showConnection(true, '在线');
    renderDevices();
  },
  offline: () => {
    stopViewerAnnotation(current, true);
    if (profile) profile.ready = false;
    devices = devices.map((device) => ({ ...device, online: false }));
    showConnection(false, '离线，正在重连');
    renderDevices();
  },
  devices: async (data) => { devices = data.devices; renderDevices(); await connectDeviceShortcut(); },
  'display-mode-preference': ({ enabled }) => {
    if (!profile) return;
    profile.displayModesEnabled = enabled === true;
    $('allow-display-modes').checked = profile.displayModesEnabled;
    updateHost();
    if (current?.role === 'host') void sendHostScreenModes(current);
  },
  'device-shortcut': takeDeviceShortcut,
  'cli-connect': async ({ id, peer, permissions, directOnly, diagnosticId, audioMode }) => {
    if (!profile || current || reconnectingCall) {
      await api.reportControllerFailure(id, 'initialization');
      return;
    }
    await startControllerCall(id, peer, permissions, directOnly, diagnosticId, audioMode);
  },
  'session-mini-exited': ({ id }) => {
    if (current?.id === id) showMiniLayout(current, false);
  },
  notice: (data) => notice(data.message),
  closed: async ({ id, message, reconnecting, peerEnded }) => {
    const call = calls.get(id);
    if (!call) return;
    if (reconnecting && current === call && call.role === 'controller' && !call.localCloseRequested) {
      reconnectingCall = { id, viewOnlyOverride: call.viewOnlyOverride, muted: video.muted };
      $('connection-recovery-title').textContent = call.fileOnly ? '正在恢复文件传输连接' : '正在恢复远程连接';
      try {
        destroyCall(id);
      } finally {
        $('connection-recovery').hidden = false;
      }
      return;
    }
    try {
      if (call === current && !call.localCloseRequested) {
        const requiredChannel = call.fileOnly ? call.fileChannel : call.tcpOnly ? call.tcpMapChannel : call.channel;
        const incomplete = !call.directPathVerified || (requiredChannel?.readyState !== 'open' && !call.establishedReported);
        const reason = call.directFailureReason || (peerEnded && incomplete ? '对端结束连接。' : undefined);
        if (reason) await retainLastIceDiagnostics(call, reason);
      }
    } finally {
      destroyCall(id, call.localCloseRequested ? '已断开连接。' : call.closeMessage || message);
    }
  },
  'recovery-ended': ({ id, message }) => {
    if (clearReconnectingCall(id)) notice(message);
  },
  recover: async ({ id, recoverFrom, peer, permissions, directOnly, audioMode, diagnosticId }) => {
    const preferences = clearReconnectingCall(recoverFrom);
    if (!preferences) {
      await api.close(id);
      return;
    }
    notice('');
    await startControllerCall(id, peer, permissions, directOnly, diagnosticId, audioMode, preferences);
  },
  'login-offer': prepareLogin,
  'login-ended': ({ id }) => dropLogin(id),
  'login-candidate': async ({ id, candidate }) => {
    const entry = loginPeers.get(id);
    if (!entry) return;
    if (entry.remoteSet) await entry.rtc.addIceCandidate(candidate).catch(() => {});
    else if (entry.incoming.length < 64) entry.incoming.push(candidate);
  },
  'host-offer': startHost,
  'hdr-media-offer': ({ id, request, sdp, encodedWidth, encodedHeight }) => {
    const call = calls.get(id);
    if (!call || call.hdrMediaRequest !== request) return;
    sendHostHdrEvent(call, { type: 'hdr-media-offer', request, sdp, encodedWidth, encodedHeight, relay: call.usingRelay === true });
  },
  'hdr-media-sdr': ({ id, request, display }) => {
    const call = calls.get(id);
    if (!call || call.hdrMediaRequest !== request || display !== call.displayId) return;
    call.hdrSourcePaused = true;
    if (call.hdrMediaPresented) {
      call.hdrMediaPresented = false;
      void setHostEncoding(call, call.lastQuality || autoQuality).catch(() => {});
    }
    sendHostHdrEvent(call, { type: 'hdr-media-sdr', request, display });
  },
  'hdr-media-ended': ({ id, request }) => {
    const call = calls.get(id);
    if (call?.hdrMediaRequest === request) stopHostHdrMedia(call);
  },
  'native-capture-failed': ({ id, token }) => {
    const call = calls.get(id);
    if (current !== call || call?.nativeCapture?.token !== token) return;
    call.nativeCapture.failed = true;
    if (call.descriptionApplied) void restoreHostVideo(call);
  },
  'display-change': fetchProfile,
  'remote-folder-config': (config) => setRemoteFolderConfig(config, true),
  'remote-folder-offer-canceled': ({ id, fileId }) => calls.get(id)?.files?.revokeBrowseOffer(fileId),
  'remote-folder-access': ({ id, blocked }) => {
    const call = calls.get(id);
    if (!call || current !== call || call.role !== 'host' || typeof blocked !== 'boolean') return;
    call.remoteFolderBlocked = blocked;
    refreshRemoteFolderRoute(call, blocked);
  },
  'view-ink-closed': ({ id, request }) => {
    if (current?.id === id && current.hostInk?.request === request) stopHostAnnotation(current, true);
  },
  'preview-input-revoked': ({ id, display, token }) => {
    const call = current;
    if (call?.id !== id) return;
    for (const slot of call.previewSlots || []) {
      if (slot.input?.display === display && slot.input.token === token) {
        slot.input = undefined;
        sendPreviewState(call, slot, 0, true);
      }
    }
  },
  'secure-desktop-state': ({ id, locked, privacyActive }) => {
    const call = current;
    if (!call || call.id !== id || call.role !== 'host' || typeof locked !== 'boolean') return;
    if (call.hostSecureDesktop === locked) return;
    call.hostSecureDesktop = locked;
    call.desktopRevision++;
    if (privacyActive) showPrivacyState(call, { enabled: true });
    if (call.lockedMedia) {
      if (locked) call.cancelCapture?.();
      else void resumeLockedCapture(call);
    } else if (locked) {
      suspendHostMotion(call, true);
      call.cancelCapture?.();
      call.cancelCaptureFrame?.();
      void stopHostPreview(call);
      void showLockedMedia(call);
    }
    syncHostCursor(call);
    void announceSecureDesktop(call);
  },
  'host-output-mute': ({ id, available, muted, reason }) => {
    const call = current;
    if (call?.id !== id || call.role !== 'host') return;
    const blocked = ['device-change', 'restore-failed', 'audio-lost'].includes(reason);
    if (blocked) call.outputMuteBlocked = true;
    publishOutputMute(call, { available, muted }, undefined, blocked ? reason : undefined);
    if (reason === 'device-change') outputMuteStatus('Windows 输出设备已更换。重新连接后可再静音。');
    if (reason === 'local-change') outputMuteStatus('本机已恢复声音。');
    if (reason === 'audio-lost') outputMuteStatus('静音后检测不到系统声音，已恢复本机输出。');
  },
  'clipboard-changed': ({ id, text }) => {
    const call = calls.get(id);
    if (!call || !canUseClipboard(call) || typeof text !== 'string') return;
    sendData(call, { type: 'clipboard', text });
  },
  'hosting-stopped': async () => { await fetchProfile(); notice('显示器断开，已停止共享。'); },
  'pin-cleared': () => { $('pair-code').hidden = true; $('pin-value').value = ''; },
  'host-apps-changed': async () => {
    if (current?.role === 'host') await current.remoteApps?.advertise();
    if (remoteAppDialog?.local) await refreshHostAppDialog(remoteAppDialog);
  },
  'tcp-map-send': ({ id, token, packet }) => {
    const call = current;
    if (call?.id !== id || call.tcpMap?.token !== token || !call.tcpMap.live || call.tcpMapChannel?.readyState !== 'open') return;
    try {
      call.tcpMapChannel.send(packet);
      void api.tcpMapSent({ id, token }).catch(() => {});
    } catch {
      syncTcpMapSession(call, true);
    }
  },
  'tcp-map-state': ({ id, token, state }) => {
    if (current?.id === id && current.tcpMap?.token === token) getTcpMappingUi().updateSessionState(state);
  },
  'tcp-map-close': ({ id, token }) => {
    if (current?.id === id && current.tcpMap?.token === token) syncTcpMapSession(current, true);
  },
  'disk-mount-send': ({ id, token, packet }) => {
    const call = current;
    if (call?.id !== id || call.diskMount?.token !== token || !call.diskMount.live || call.diskMountChannel?.readyState !== 'open') return;
    try { call.diskMountChannel.send(packet); }
    catch { syncDiskMountSession(call, true); }
  },
  'disk-mount-state': ({ id, token, state }) => {
    if (current?.id === id && current.diskMount?.token === token) getDiskMountUi().updateState(state);
  },
  'disk-mount-error': ({ id, token, reason }) => {
    if (current?.id === id && current.diskMount?.token === token) getDiskMountUi().reportFailure(reason);
  },
  'disk-mount-close': ({ id, token }) => {
    if (current?.id === id && current.diskMount?.token === token) syncDiskMountSession(current, true);
  },
  'host-drop-files': async ({ id, filenames }) => {
    const call = calls.get(id);
    if (!call || !isActiveCall(call) || !Array.isArray(filenames) || !filenames.length || !canDropFile(call)) return;
    const queue = filenames.slice(0, 32);
    await call.files.drop({
      count: queue.length,
      skipped: filenames.length - queue.length,
      takeNext: (sessionId) => queue.length ? api.dropSendFile(sessionId, queue.shift()) : Promise.resolve(null)
    });
  },
  candidate: async ({ id, candidate }) => {
    const call = calls.get(id);
    if (!call) return;
    noteDirectCandidate(call, 'remote', candidate.candidate);
    if (!call.remoteSet) {
      if (call.incoming.length < 96) call.incoming.push(candidate);
    } else {
      try { await call.rtc.addIceCandidate(candidate); } catch { /* Stale ICE generation. */ }
    }
  },
  answer: async ({ id, sdp, permissions, restart, directRestart, repeatDirectRestart, separateAudio, androidPlaybackAudio, motionInput,
    cursorOverlay, maxCustomBitrateKbps, qualityPresets, initialQualityApplied, relayFallback }) => {
    const call = calls.get(id);
    if (!call) return;
    try {
      if (call.fileOnly !== isFileOnly(permissions)) throw Error('对端返回的会话权限与请求不符。');
      clearTimeout(call.offerTimeout);
      call.permissions = permissions;
      if (!restart) call.relayFallback = relayFallback === true;
      call.androidPlaybackAudio = androidPlaybackAudio === true;
      if (!restart && cursorOverlay === true && call.role === 'controller' && !call.fileOnly && permissions.includes('view')) {
        call.cursorOverlay = createCursorOverlay({
          video, viewport: $('primary-viewport'), canvas: $('remote-cursor'),
          canPaint: (display) => viewerCursorControl(call) && routeAllowed(call) && !call.restartInProgress &&
            call.displayId === display && !call.displaySwitch && !call.screenModePending &&
            call.viewerCursorChannel?.readyState === 'open' && video.srcObject === call.media && !video.hidden,
          canPredict: () => controllerPointerReady(call) && document.pointerLockElement !== video,
          hostScale: () => call.remoteDisplays?.find((item) => item.id === call.displayId)?.scaleFactor || 1,
        });
      }
      noteDescriptionCandidates(call, 'remote', sdp);
      await call.rtc.setRemoteDescription({ type: 'answer', sdp });
      if (!isActiveCall(call)) return;
      if (!call.fileOnly) {
        const hasAudio = call.audioTransceiver?.currentDirection === 'recvonly';
        const mode = call.audioMode === 'silent' ? '低延迟（不传声音）' : call.androidPlaybackAudio ? 'Android 系统声音' : !hasAudio ? '未收到被控端音轨' :
          separateAudio === true ? '低延迟（保留声音）' : call.audioMode === 'separate' ? '声音与画面同步（被控端未确认低延迟）' : '声音与画面同步';
        $('session-audio').textContent = '声音模式 · ' + mode;
        $('session-audio').hidden = false;
        $('toggle-mute').hidden = !hasAudio && !call.androidPlaybackAudio;
      }
      call.descriptionApplied = true;
      call.remoteSet = true;
      call.initialAnswer = true;
      if (!restart) {
        const quality = call.qualityControl;
        if (quality) {
          quality.startupApplied = initialQualityApplied;
          quality.supportsPresets = qualityPresets === true;
          quality.maxCustomBitrateKbps = customBitrateCapability(maxCustomBitrateKbps);
          showQualitySelection(call, controllerQualityForHost(quality.saved, quality.supportsPresets, quality.maxCustomBitrateKbps),
            quality.saved);
        }
        call.directRestart = directRestart === true;
        call.repeatDirectRestart = call.directRestart && repeatDirectRestart === true;
        if (call.repeatDirectRestart) call.restartStarts = [];
        if (motionInput === true && permissions.includes('input') && call.pointerMotion) {
          try {
            const channel = call.rtc.createDataChannel('motion', { ordered: false, maxRetransmits: 0 });
            call.pointerMotionChannel = channel;
            channel.onclose = call.pointerMotion.channelClosed;
          } catch { /* Older peers and failed motion channels use ordered input. */ }
        }
      }
      call.files?.refresh();
      refreshViewingMode(call);
      await flushIncoming(call);
      call.restartInProgress = false;
      call.cursorOverlay?.sync();
      if (!call.directPathVerified) armRecoveryDeadline(call, directTimeout);
      void showPath(call);
    } catch (error) {
      if (call === current) await api.close(id);
      throw error;
    }
  },
  'restart-offer': async ({ id, sdp, turn }) => {
    const call = calls.get(id);
    if (!call || call.role !== 'host' || (turn !== false && (turn !== true || !call.relayFallback))) return;
    call.hostCursor?.stop();
    clearTimeout(call.deadline);
    call.deadline = undefined;
    suspendHostMotion(call);
    stopHostAnnotation(call, true);
    revokeHostPreviewInput(call, false);
    call.inputRestartPending = true;
    clearOutputMuteRoute(call);
    syncTcpMapSession(call, true);
    call.remoteApps?.refresh(true);
    call.imageClipboard?.refresh();
    call.files?.refreshFolder();
    refreshRemoteFolderRoute(call, true);
    resetIcePhase(call);
    call.remoteSet = false;
    call.incoming = [];
    call.canSendCandidates = false;
    call.outgoing = [];
    call.announcedCandidates?.local.clear();
    call.announcedCandidates?.remote.clear();
    noteDescriptionCandidates(call, 'remote', sdp);
    try {
      await capturePreviousIceDiagnostics(call);
      if (call !== current) return;
      if (turn && !call.usingRelay && !await switchToRelay(call)) return;
      call.restartCount++;
      armRecoveryDeadline(call, directTimeout);
      await localAnswer(call, sdp, true);
    } catch (error) {
      if (call === current) await api.close(id);
      throw error;
    }
  }
};

function pointerPosition(event) {
  if (!video.videoWidth || !video.videoHeight) return null;
  const box = video.getBoundingClientRect();
  const scale = Math.min(box.width / video.videoWidth, box.height / video.videoHeight);
  const width = scale * video.videoWidth;
  const height = scale * video.videoHeight;
  return {
    x: Math.max(0, Math.min(1, (event.clientX - box.left - (box.width - width) / 2) / width)),
    y: Math.max(0, Math.min(1, (event.clientY - box.top - (box.height - height) / 2) / height))
  };
}

function sendInput(event) {
  const call = current;
  if (call?.role !== 'controller' || !canControl(call) ||
      call.rtc.connectionState !== 'connected' || call.restartInProgress) return false;
  if ((call.displaySwitch || call.screenModePending || call.mini || call.miniTransition) && event.type !== 'release') return false;
  if (call.resetRemoteInput) {
    if (!sendData(call, { type: 'release' })) return false;
    call.resetRemoteInput = false;
    if (event.type === 'release') return true;
  }
  return sendData(call, event);
}

function clearPendingMove() {
  current?.pointerMotion?.clear();
}

function controllerPointerReady(call) {
  return current === call && call.role === 'controller' && canControl(call) && routeAllowed(call) &&
    isMotionControl(call.channel) && call.rtc.connectionState === 'connected' && !call.restartInProgress &&
    !call.previewInputOwner && !call.displaySwitch && !call.screenModePending && !call.mini && !call.miniTransition;
}

video.addEventListener('pointermove', (event) => {
  const call = current;
  if (!call?.pointerMotion || !controllerPointerReady(call)) return;
  if (document.pointerLockElement === video) {
    call.pointerMotion.relative(Math.round(event.movementX), Math.round(event.movementY));
    return;
  }
  const point = pointerPosition(event);
  if (point) {
    call.pointerMotion.move(point, event.buttons === 0);
    if (event.pointerType === 'mouse') call.cursorOverlay?.predict(point);
  }
});
for (const [eventName, down] of [['pointerdown', true], ['pointerup', false]]) {
  video.addEventListener(eventName, (event) => {
    if (current?.previewInputOwner) {
      if (!down) return;
      releaseInput();
    }
    const position = pointerPosition(event);
    if (document.pointerLockElement === video) {
      const moved = current?.pointerMotion?.flushRelative() !== false;
      clearPendingMove();
      if (!moved && down) return releaseInput();
      if (sendInput({ type: 'relbutton', button: event.button, down })) event.preventDefault();
      else if (!down) releaseInput();
      return;
    }
    clearPendingMove();
    if (position && sendInput({ type: 'button', button: event.button, down, ...position })) {
      if (event.pointerType === 'mouse') current?.cursorOverlay?.predict(position);
      event.preventDefault();
      if (down) {
        video.focus();
        video.setPointerCapture(event.pointerId);
      }
    }
  });
}
video.addEventListener('contextmenu', (event) => event.preventDefault());
function releaseInput({ keepPointerLock = false } = {}) {
  clearPendingMove();
  if (!keepPointerLock && document.pointerLockElement === video) document.exitPointerLock();
  const call = current;
  call?.cursorOverlay?.endPrediction();
  if (call?.role !== 'controller' || !call.permissions.includes('input')) return;
  call.previewInputOwner = undefined;
  call.keyboard?.clear();
  call.previewKeyboard?.clear();
  call.resetRemoteInput = !sendData(call, { type: 'release' });
}

video.addEventListener('pointercancel', releaseInput);
video.addEventListener('pointerleave', () => current?.cursorOverlay?.endPrediction());
document.addEventListener('pointerlockchange', () => releaseInput({ keepPointerLock: true }));
video.addEventListener('wheel', (event) => {
  if (current?.previewInputOwner) releaseInput();
  const call = current;
  if (!call || !controllerPointerReady(call)) return;
  if (document.pointerLockElement === video) {
    if (call.pointerMotion?.flushRelative() === false) return releaseInput();
  } else {
    const point = pointerPosition(event);
    if (point && !sendInput({ type: 'move', ...point })) return;
  }
  clearPendingMove();
  const scale = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 240 : 1;
  if (sendInput({ type: 'wheel', deltaX: event.deltaX * scale, deltaY: event.deltaY * scale })) event.preventDefault();
}, { passive: false });
video.addEventListener('keydown', (event) => {
  const call = current;
  if (!call?.keyboard || keyboardEditor?.call === call || call.viewOnlyOverride || !call.permissions.includes('input') || call.displaySwitch || call.screenModePending ||
      call.restartInProgress || call.mini || call.miniTransition || !routeAllowed(call)) return;
  if (call.previewInputOwner) releaseInput();
  if (event.code === 'KeyP' && event.ctrlKey && event.altKey && event.shiftKey) {
    releaseInput();
    return;
  }
  if (call.keyboard.down(event.code, event.repeat)) event.preventDefault();
});
video.addEventListener('keyup', (event) => {
  if (current?.mini || current?.miniTransition || current?.previewInputOwner) return;
  if (current?.keyboard?.up(event.code)) event.preventDefault();
});

const fallbackShortcuts = defaultLocalShortcuts();
const shortcutButtons = {
  fullscreen: 'toggle-fullscreen', mute: 'toggle-mute', privacy: 'toggle-privacy',
  viewOnly: 'toggle-view-only', files: 'send-file', disconnect: 'disconnect'
};
const primaryShortcutInput = makeLocalShortcutInput(() => profile?.localShortcuts || fallbackShortcuts, invokeLocalShortcut);
const previewShortcutInput = makeLocalShortcutInput(() => profile?.localShortcuts || fallbackShortcuts, invokeLocalShortcut);

function showLocalShortcutLabels() {
  const bindings = profile?.localShortcuts || fallbackShortcuts;
  const shortcuts = { ...shortcutButtons, mini: 'session-mini' };
  for (const [action, id] of Object.entries(shortcuts)) $(id).title = bindings[action] ? localShortcutLabel(bindings[action]) : '';
  $('mini-return').title = $('session-mini').title;
}

function invokeLocalShortcut(action) {
  const call = current;
  if (call?.role !== 'controller' || call.miniTransition || document.querySelector('dialog[open]')) return false;
  if (action === 'mini') {
    if (!call.mini && !canEnterMini(call)) return false;
    void run(toggleSessionMini)();
    return true;
  }
  if (action === 'previousDisplay' || action === 'nextDisplay') {
    const control = $('remote-display');
    const options = [...control.options];
    const index = options.findIndex(({ value }) => value === call.displayId);
    if (call.mini || options.length < 2 || index < 0 || control.disabled || $('remote-display-wrap').hidden || !routeAllowed(call)) return false;
    releaseInput();
    control.value = options[(index + (action === 'nextDisplay' ? 1 : options.length - 1)) % options.length].value;
    control.dispatchEvent(new Event('change'));
    return true;
  }
  if (action === 'network') {
    if (call.mini) return false;
    releaseInput();
    $('ice-diagnostics').open = !sessionSection.classList.toggle('hide-network-status');
    return true;
  }
  if (action === 'pointerLock') {
    if (!controllerPointerReady(call) || !call.establishedReported) return false;
    if (document.pointerLockElement === video) document.exitPointerLock();
    else video.requestPointerLock?.()?.catch(() => notice('无法锁定鼠标。'));
    return true;
  }
  if (action === 'floatingBall') {
    if (call.mini) return false;
    const ball = $('win-floating-ball');
    ball.hidden = !ball.hidden;
    $('win-ball-menu').hidden = true;
    return true;
  }
  if (action === 'hideAllWindows') {
    void api.toggleAllWindows().catch(() => {});
    return true;
  }
  if (action === 'sendCad') {
    if (call.mini || !powerRouteReady(call) || call.pendingPower || powerDialog) return false;
    openPowerDialog();
    selectPowerAction('cad');
    return true;
  }
  if (action === 'taskManager' || action === 'showDesktop' || action === 'showWindows') {
    if (call.mini) return false;
    return sendQuickSystemAction(call, action);
  }
  if (action === 'screenshot') {
    if (call.mini) return false;
    return captureRemoteScreenshot(call);
  }
  const button = $(call.mini && action === 'mute' ? 'mini-mute' : call.mini && action === 'disconnect' ? 'mini-disconnect' : shortcutButtons[action]);
  if (!button || button.disabled || button.hidden || (call.mini && action !== 'mute' && action !== 'disconnect')) return false;
  releaseInput();
  button.click();
  return true;
}

function consumeLocalKey(event) {
  event.preventDefault();
  event.stopImmediatePropagation();
}

function applyLocalShortcut(event, down, input) {
  if (!down) {
    const recorded = shortcutCaptureKeys.delete(event.code);
    if (input.up(event) || recorded) consumeLocalKey(event);
    return;
  }
  if (!event.repeat) shortcutCaptureKeys.delete(event.code);
  else if (shortcutCaptureKeys.has(event.code)) {
    consumeLocalKey(event);
    return;
  }
  if (localShortcutDraft) {
    if (!shortcutRecording) return;
    consumeLocalKey(event);
    shortcutCaptureKeys.add(event.code);
    if (event.repeat || /^(?:Control|Alt|Shift|Meta)(?:Left|Right)$/.test(event.code)) return;
    if (event.code === 'Escape' && !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey) {
      shortcutRecording = undefined;
      renderLocalShortcutEditor();
      return;
    }
    try {
      const shortcut = validateLocalShortcut(localShortcutFromEvent(event));
      localShortcutDraft = validateLocalShortcuts({ ...localShortcutDraft, [shortcutRecording]: shortcut });
      shortcutRecording = undefined;
      renderLocalShortcutEditor();
    } catch (error) {
      $('local-shortcuts-error').textContent = errorMessage(error);
      $('local-shortcuts-error').hidden = false;
    }
    return;
  }
  if (event.target?.closest?.('input, textarea, select, [contenteditable=true]')) return;
  if (input.down(event)) consumeLocalKey(event);
}

function renderLocalShortcutEditor() {
  const error = $('local-shortcuts-error');
  error.hidden = true;
  error.textContent = '';
  $('local-shortcuts-rows').replaceChildren(...Object.entries(localShortcutActions).map(([action, label]) => {
    const row = document.createElement('div');
    row.className = 'remote-app-row';
    const text = document.createElement('span');
    text.textContent = label;
    const controls = document.createElement('div');
    controls.className = 'controls';
    const record = document.createElement('button');
    record.type = 'button';
    record.dataset.shortcutAction = action;
    record.dataset.shortcutOperation = 'record';
    record.textContent = shortcutRecording === action ? '按下快捷键…' : localShortcutLabel(localShortcutDraft[action]);
    record.setAttribute('aria-label', `录制${label}的快捷键`);
    record.onclick = () => { shortcutRecording = action; renderLocalShortcutEditor(); };
    const disable = document.createElement('button');
    disable.type = 'button';
    disable.dataset.shortcutAction = action;
    disable.dataset.shortcutOperation = 'disable';
    disable.textContent = '清除';
    disable.disabled = !localShortcutDraft[action];
    disable.onclick = () => {
      localShortcutDraft[action] = null;
      shortcutRecording = undefined;
      renderLocalShortcutEditor();
    };
    controls.append(record, disable);
    row.append(text, controls);
    return row;
  }));
  const record = shortcutRecording && $('local-shortcuts-rows').querySelector(`[data-shortcut-action="${shortcutRecording}"][data-shortcut-operation="record"]`);
  record?.focus();
}

function openLocalShortcutEditor() {
  if (clientLocked() || localShortcutDraft || document.querySelector('dialog[open]')) return;
  releaseInput();
  localShortcutDraft = readLocalShortcuts(profile?.localShortcuts);
  renderLocalShortcutEditor();
  $('local-shortcuts-dialog').showModal();
}

function closeLocalShortcutEditor() {
  localShortcutDraft = shortcutRecording = undefined;
  $('local-shortcuts-dialog').close();
}

const shortcutCaptureKeys = new Set();
window.addEventListener('keydown', (event) => applyLocalShortcut(event, true, primaryShortcutInput), true);
window.addEventListener('keyup', (event) => applyLocalShortcut(event, false, primaryShortcutInput), true);
$('local-shortcuts').addEventListener('click', openLocalShortcutEditor);
$('session-shortcuts').addEventListener('click', openLocalShortcutEditor);
$('local-shortcuts-cancel').addEventListener('click', closeLocalShortcutEditor);
$('local-shortcuts-dialog').addEventListener('cancel', (event) => {
  event.preventDefault();
  if (!$('local-shortcuts-save').disabled) closeLocalShortcutEditor();
});
$('local-shortcuts-reset').addEventListener('click', () => {
  localShortcutDraft = defaultLocalShortcuts();
  shortcutRecording = undefined;
  renderLocalShortcutEditor();
});
$('local-shortcuts-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const save = $('local-shortcuts-save');
  if (!localShortcutDraft || save.disabled) return;
  save.disabled = true;
  $('local-shortcuts-cancel').disabled = true;
  try {
    profile.localShortcuts = await api.saveLocalShortcuts(localShortcutDraft);
    showLocalShortcutLabels();
    closeLocalShortcutEditor();
  } catch (error) {
    if (localShortcutDraft) {
      $('local-shortcuts-error').textContent = errorMessage(error);
      $('local-shortcuts-error').hidden = false;
    }
  } finally {
    save.disabled = false;
    $('local-shortcuts-cancel').disabled = false;
  }
});
video.addEventListener('loadeddata', () => updateMiniControls());
video.addEventListener('emptied', () => updateMiniControls());
function releasePrimaryInput() {
  if (!current?.previewInputOwner) releaseInput();
}
video.addEventListener('blur', releasePrimaryInput);
window.addEventListener('blur', releasePrimaryInput);

$('device-group-filter').addEventListener('change', (event) => {
  groupFilter = event.currentTarget.value;
  renderDevices();
});
$('check-update').addEventListener('click', async () => {
  const update = $('app-update-dialog');
  const status = $('app-update-status');
  const install = $('install-update');
  install.hidden = true;
  status.textContent = '正在检查 GitHub 发行版本…';
  update.showModal();
  try {
    const { current, available, canInstall } = await api.checkUpdate();
    status.textContent = available ? `当前版本 ${current}，可更新到 ${available}。` : `当前版本 ${current} 已是最新版本。`;
    if (available && !canInstall) status.textContent += ' 运行便携版可直接安装更新。';
    install.hidden = !available || !canInstall;
  } catch (error) {
    status.textContent = errorMessage(error);
  }
});
$('install-update').addEventListener('click', async () => {
  const status = $('app-update-status');
  const install = $('install-update');
  const close = $('close-update');
  install.disabled = close.disabled = true;
  status.textContent = '正在下载并校验更新，完成后将在原目录覆盖安装并重启。';
  try {
    await api.installUpdate();
  } catch (error) {
    status.textContent = errorMessage(error);
    install.disabled = close.disabled = false;
  }
});
$('app-update-dialog').addEventListener('cancel', (event) => {
  if ($('close-update').disabled) event.preventDefault();
});
$('host-remote-apps').addEventListener('click', run(async () => {
  if (clientLocked() || current || remoteAppDialog) return;
  const state = { local: true };
  remoteAppDialog = state;
  try { await refreshHostAppDialog(state); }
  catch (error) { if (remoteAppDialog === state) closeRemoteAppDialog(); throw error; }
  if (remoteAppDialog !== state || current) return;
  $('remote-app-title').textContent = '允许远端启动的本机应用';
  $('remote-app-add').hidden = false;
  $('remote-app-dialog').showModal();
}));
$('session-remote-apps').addEventListener('click', () => {
  const call = current;
  const apps = call?.remoteApps?.list();
  if (call?.role !== 'controller' || !canLaunchRemoteApp(call) || !apps?.length || remoteAppDialog) return;
  releaseInput();
  remoteAppDialog = { call, rows: apps };
  $('remote-app-title').textContent = '启动远端应用';
  $('remote-app-add').hidden = true;
  showRemoteAppRows(apps, false);
  $('remote-app-dialog').showModal();
});
$('remote-app-add').addEventListener('click', run(async () => {
  const state = remoteAppDialog;
  if (!state?.local || current || state.editing) return;
  state.editing = true;
  $('remote-app-add').disabled = true;
  try { await api.hostAppsAdd(); }
  finally { state.editing = false; await refreshHostAppDialog(state); }
}));
$('remote-app-close').addEventListener('click', closeRemoteAppDialog);
$('remote-app-dialog').addEventListener('cancel', (event) => { event.preventDefault(); closeRemoteAppDialog(); });
$('device-key-map').addEventListener('click', run(async () => {
  const device = pendingPeer;
  if (device) await showKeyboardEditor(device.id, device.name);
}));
$('create-device-shortcut').addEventListener('click', run(async () => {
  const device = pendingPeer;
  if (!device?.remembered) return;
  const button = $('create-device-shortcut');
  button.disabled = true;
  try {
    if (await api.createDeviceShortcut({ peer: device.id, name: device.name })) notice('已创建设备快捷方式。');
  } finally {
    button.disabled = false;
  }
}));
$('cancel-device-shortcut').addEventListener('click', clearDeviceShortcut);
$('session-key-map').addEventListener('click', run(async () => {
  const call = current;
  if (call?.role !== 'controller' || !canControl(call)) return;
  await showKeyboardEditor(call.peer, devices.find(({ id }) => id === call.peer)?.name || '远端电脑', call);
}));
$('keyboard-map-dialog').addEventListener('cancel', (event) => { event.preventDefault(); closeKeyboardEditor(); });
$('keyboard-map-cancel').addEventListener('click', closeKeyboardEditor);
$('keyboard-map-add').addEventListener('click', () => {
  keyboardMapRow({ source: '', target: '' }).querySelector('select').focus();
});
$('keyboard-map-reset').addEventListener('click', () => {
  $('keyboard-map-rows').replaceChildren();
  $('keyboard-map-add').disabled = false;
  $('keyboard-map-error').hidden = true;
});
$('keyboard-map-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const editor = keyboardEditor;
  const button = $('keyboard-map-save');
  if (!editor || button.disabled) return;
  const rows = [...$('keyboard-map-rows').children].map((row) => ({
    source: row.querySelector('[name=source]').value, target: row.querySelector('[name=target]').value
  }));
  const error = $('keyboard-map-error');
  if (!validateKeyboardMap(rows)) {
    error.textContent = '每个实体按键只能设置一个映射。';
    error.hidden = false;
    return;
  }
  button.disabled = true;
  try {
    const saved = await api.keyMapping({ peer: editor.peer, origin: editor.origin, rows });
    if (editor.call && current === editor.call) {
      editor.call.keyboard?.configure(saved);
      editor.call.previewKeyboard?.configure(saved);
    }
    if (keyboardEditor === editor) closeKeyboardEditor();
  } catch (failure) {
    if (keyboardEditor === editor) {
      error.textContent = errorMessage(failure);
      error.hidden = false;
    }
  } finally {
    button.disabled = false;
  }
});
$('manage-device-groups').addEventListener('click', () => openGroupEditor());
$('device-group-choice').addEventListener('change', updateGroupEditor);
$('cancel-device-group').addEventListener('click', () => $('device-group-dialog').close());
$('device-group-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const group = $('device-group-choice').value;
  const peer = groupEditorPeer;
  const name = $('device-group-name').value;
  if (group === 'new') void submitGroupEdit({ action: 'create', name, peer });
  else if (peer) void submitGroupEdit({ action: 'assign', group: group || null, peer });
  else void submitGroupEdit({ action: 'rename', group, name });
});
$('delete-device-group').addEventListener('click', () => {
  const group = $('device-group-choice').value;
  const name = profile.deviceOrganization.groups[group];
  if (name && window.confirm('删除「' + name + '」？其中的设备将移回未分组。')) {
    void submitGroupEdit({ action: 'delete', group });
  }
});

$('enroll-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = $('enroll-submit');
  if (button.disabled) return;
  const errorPanel = $('enroll-error');
  errorPanel.hidden = true;
  errorPanel.textContent = '';
  button.disabled = true;
  button.textContent = '正在登记…';
  try {
    await api.enroll({ origin: $('server').value, name: $('name').value, token: $('token').value });
    $('token').value = '';
    await fetchProfile();
    if (!profile.ready) showConnection(false, '正在连接服务器');
  } catch (error) {
    errorPanel.hidden = false;
    errorPanel.textContent = errorMessage(error);
  } finally {
    button.disabled = false;
    button.textContent = '登记设备';
  }
});
$('toggle-host').addEventListener('click', run(async () => {
  if (clientLocked() && !profile.hosting) return;
  notice('');
  if (clientLocked()) await api.hosting({ enabled: false, emergency: true });
  else await api.hosting({ enabled: !profile.hosting, display: $('display').value, restore: $('restore-host').checked });
  await fetchProfile();
}));
$('client-lock-settings').addEventListener('click', run(() => api.clientLock({
  action: 'open', mode: clientLockState?.configured ? 'change' : 'setup'
})));
$('client-lock-now').addEventListener('click', run(() => api.clientLock({ action: 'lock' })));
$('client-lock-remove').addEventListener('click', run(() => api.clientLock({ action: 'open', mode: 'remove' })));
$('client-lock-unlock').addEventListener('click', run(() => api.clientLock({ action: 'open', mode: 'unlock' })));
for (const [id, action] of [['share-remote-folder', 'chooseRemoteFolder'], ['clear-remote-folder', 'clearRemoteFolder']]) {
  $(id).addEventListener('click', run(async () => {
    if (clientLocked() || remoteFolderConfigBusy) return;
    remoteFolderConfigBusy = true;
    refreshRemoteFolderConfig();
    try {
      const revision = remoteFolderConfigRevision;
      const config = await api[action]();
      if (revision === remoteFolderConfigRevision) setRemoteFolderConfig(config, true);
    } finally {
      remoteFolderConfigBusy = false;
      refreshRemoteFolderConfig();
    }
  }));
}
$('relay-fallback').addEventListener('change', run(async () => {
  const checkbox = $('relay-fallback');
  checkbox.disabled = true;
  try {
    await api.relayFallback(checkbox.checked);
  } finally {
    await fetchProfile();
  }
}));
$('restore-host').addEventListener('change', run(async () => {
  if (clientLocked() || !profile.hosting) return;
  await api.hosting({ enabled: true, display: $('display').value, restore: $('restore-host').checked });
  await fetchProfile();
}));
$('allow-display-modes').addEventListener('change', run(async () => {
  const checkbox = $('allow-display-modes');
  checkbox.disabled = true;
  try {
    await api.setDisplayModesEnabled(checkbox.checked);
  } finally {
    await fetchProfile();
    if (current?.role === 'host') void sendHostScreenModes(current);
  }
}));
$('allow-host-output-mute').addEventListener('change', run(async () => {
  const checkbox = $('allow-host-output-mute');
  checkbox.disabled = true;
  try {
    await api.setHostOutputMuteAllowed(checkbox.checked);
  } finally {
    await fetchProfile();
    if (current?.role === 'host') void refreshHostOutputMute(current);
  }
}));
$('screen-mode-select').addEventListener('change', () => { if (current) renderScreenModes(current); });
$('screen-mode-apply').addEventListener('click', () => requestScreenMode(current));
$('screen-mode-match')?.addEventListener('click', () => { if (current) applyAdaptiveScreenMode(current); });
$('screen-mode-follow-local')?.addEventListener('change', () => {
  if (!current) return;
  const enabled = $('screen-mode-follow-local').checked;
  setFollowLocalEnabled(current, enabled);
  if (enabled) applyAdaptiveScreenMode(current);
});
$('session-screenshot')?.addEventListener('click', () => { if (current) captureRemoteScreenshot(current); });
for (const id of ['minimize-tray', 'prevent-sleep', 'lock-on-disconnect', 'keep-session-on-lock', 'launch-login']) {
  $(id)?.addEventListener('change', run(async () => {
    if (id === 'lock-on-disconnect' && $('session-lock-on-disconnect')) {
      $('session-lock-on-disconnect').checked = $('lock-on-disconnect').checked;
    }
    await api.preferences({
      minimizeToTray: $('minimize-tray').checked,
      preventSleep: $('prevent-sleep').checked,
      lockOnDisconnect: $('lock-on-disconnect').checked,
      keepSessionOnLock: $('keep-session-on-lock')?.checked === true,
      launchAtLogin: $('launch-login').checked
    });
    await fetchProfile();
  }));
}
$('session-lock-on-disconnect')?.addEventListener('change', run(async () => {
  const checked = $('session-lock-on-disconnect').checked;
  $('lock-on-disconnect').checked = checked;
  await api.preferences({ lockOnDisconnect: checked });
  await fetchProfile();
}));
$('remote-power').addEventListener('click', openPowerDialog);
$('windows-sign-in').addEventListener('click', run(async () => {
  const call = current;
  if (!windowsSignInReady(call)) return;
  const saved = await api.windowsPassword(call.id).catch(() => null);
  if (!windowsSignInReady(call)) return;
  if (saved) {
    sendWindowsSignIn(call, saved);
  } else if (!$('windows-sign-in-dialog').open) {
    $('windows-sign-in-dialog').showModal();
    $('windows-sign-in-password').focus();
  }
}));
$('windows-sign-in-dialog').addEventListener('cancel', closeWindowsSignInDialog);
$('windows-sign-in-cancel').addEventListener('click', closeWindowsSignInDialog);
$('windows-sign-in-form').addEventListener('submit', run(async (event) => {
  event.preventDefault();
  const call = current;
  const password = $('windows-sign-in-password').value;
  const remember = $('windows-sign-in-remember').checked;
  closeWindowsSignInDialog();
  if (sendWindowsSignIn(call, password) && remember) await api.windowsPassword(call.id, password);
}));
for (const action of powerActions.keys()) {
  $('remote-power-' + action).addEventListener('click', () => selectPowerAction(action));
}
$('remote-power-taskmgr')?.addEventListener('click', () => { closePowerDialog(); if (current) sendQuickSystemAction(current, 'taskManager'); });
$('remote-power-desktop')?.addEventListener('click', () => { closePowerDialog(); if (current) sendQuickSystemAction(current, 'showDesktop'); });
$('remote-power-windows')?.addEventListener('click', () => { closePowerDialog(); if (current) sendQuickSystemAction(current, 'showWindows'); });
$('remote-power-confirm').addEventListener('click', confirmPowerAction);
$('remote-power-cancel').addEventListener('click', closePowerDialog);
$('remote-power-dialog').addEventListener('close', () => { powerDialog = undefined; });
function confirmDisplaySwitch(call, message = '') {
  const pending = call.displaySwitch;
  if (!pending || pending.frame !== undefined) return;
  pending.frame = video.requestVideoFrameCallback(() => {
    if (current !== call || call.displaySwitch !== pending) return;
    clearTimeout(pending.timeout);
    clearPendingMove();
    call.displaySwitch = undefined;
    call.cursorOverlay?.sync();
    $('remote-display').disabled = false;
    if (call.displayId) $('remote-display').value = call.displayId;
    refreshPreview(call);
    refreshScreenModes(call);
    if (call.qualityControl) showQualityState(call);
    notice(message);
  });
}

$('remote-display').addEventListener('change', run(async () => {
  const call = current;
  const select = $('remote-display');
  const target = select.value;
  if (!call || call.role !== 'controller' || call.displaySwitch || call.screenModePending || !target || target === call.displayId) return;
  clearPendingMove();
  call.keyboard?.clear();
  if (call.permissions.includes('input') && !sendData(call, { type: 'release' })) {
    call.resetRemoteInput = true;
    select.value = call.displayId;
    return;
  }
  if (!sendData(call, { type: 'switch-display', display: target })) {
    select.value = call.displayId;
    return;
  }
  stopViewerAnnotation(call, true);
  clearPreviewControllerBinding(call);
  closeAllPreviewWindows();
  select.disabled = true;
  notice('');
  call.displaySwitch = { target, previous: call.displayId, explicit: call.supportsDisplaySwitchResult, timeout: setTimeout(() => {
    if (current !== call) return;
    notice('未能确认远端显示器，已暂停操控。请重新连接。');
  }, 10_000) };
  call.cursorOverlay?.sync();
  refreshPreview(call);
  renderScreenModes(call);
  if (call.qualityControl) showQualityState(call);
}));
$('preview-display').addEventListener('change', () => {
  const call = current;
  const slot0 = controllerPreviewSlots(call)[0];
  const target = $('preview-display').value;
  if (call?.role !== 'controller' || !slot0?.supported || slot0.request || call.displaySwitch || call.screenModePending ||
      call.privacyActive || target === (slot0.displayId || '')) return;
  requestControllerPreviewSlot(call, slot0, target, false);
});
$('detach-preview').addEventListener('click', run(async () => {
  const win0 = previewWindows.get(0);
  if (win0?.isOpen()) {
    win0.close();
    return;
  }
  const slot0 = controllerPreviewSlots(current)[0];
  if (!current || !slot0 || $('detach-preview').hidden || !secondaryVideo.srcObject) return;
  if (document.pictureInPictureElement === secondaryVideo) return;
  if (!openPreviewWindowForSlot(current, slot0)) throw Error('无法打开副屏窗口。');
}));
$('pip-preview').addEventListener('click', run(async () => {
  if (document.pictureInPictureElement === secondaryVideo) await document.exitPictureInPicture();
  else if (secondaryVideo.srcObject && secondaryVideo.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
    await secondaryVideo.requestPictureInPicture();
  }
}));
secondaryVideo.addEventListener('loadeddata', () => refreshPreviewWindow());
secondaryVideo.addEventListener('emptied', () => refreshPreviewWindow());
if (document.pictureInPictureEnabled) {
  secondaryVideo.addEventListener('enterpictureinpicture', () => {
    $('pip-preview').textContent = '退出画中画';
    refreshPreviewWindow();
  });
  secondaryVideo.addEventListener('leavepictureinpicture', () => {
    $('pip-preview').textContent = '画中画';
    refreshPreviewWindow();
  });
}
$('toggle-privacy').addEventListener('click', run(async () => {
  const call = current;
  if (!call || call.fileOnly) return;
  const next = !call.privacyActive;
  if (call.role === 'host') {
    await setHostPrivacy(call, next);
  } else if (!call.privacyRequest && canControl(call) && sendData(call, { type: 'privacy', enabled: next })) {
    call.privacyRequest = setTimeout(() => {
      call.privacyRequest = undefined;
      if (current === call) notice('未收到防窥切换确认。');
    }, 35_000);
  }
}));
$('toggle-host-output-mute').addEventListener('click', run(async () => {
  const call = current;
  if (!call || call.outputMuteChanging || call.outputMuteRequest) return;
  const muted = !call.outputMuteActive;
  if (call.role === 'host') {
    if (!muted || hostOutputAudioLive(call)) await changeHostOutputMute(call, muted);
    return;
  }
  if (!outputMuteRoute(call) || !canControl(call) || !call.remoteOutputMuteAvailable) return;
  const request = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  if (!sendData(call, { type: 'host-output-mute', v: 1, request, muted })) {
    outputMuteStatus('未能发送静音请求。');
    return;
  }
  outputMuteStatus('等待被控电脑确认…');
  call.outputMuteRequest = { id: request, timer: setTimeout(() => {
    if (current !== call || call.outputMuteRequest?.id !== request) return;
    call.outputMuteRequest = undefined;
    outputMuteStatus('未收到被控电脑确认。');
    renderOutputMute(call);
  }, 5500) };
  renderOutputMute(call);
}));
function toggleSessionMute() {
  if (current?.role !== 'controller' || current.fileOnly) return;
  video.muted = !video.muted;
  current.androidShareAudio?.refresh();
  $('toggle-mute').textContent = video.muted ? '取消静音' : '静音';
  updateMiniControls();
}
$('toggle-mute').addEventListener('click', toggleSessionMute);
$('session-mini').addEventListener('click', run(toggleSessionMini));
$('mini-return').addEventListener('click', run(toggleSessionMini));
$('mini-mute').addEventListener('click', toggleSessionMute);
$('mini-opacity').addEventListener('input', () => {
  if (!current?.mini) return;
  const opacity = Number($('mini-opacity').value);
  $('mini-opacity-value').value = opacity + '%';
  void api.setSessionMiniOpacity(current.id, opacity).catch(() => {});
});
$('mini-disconnect').addEventListener('click', run(() => {
  if (!current?.mini) return;
  return disconnectForegroundCall();
}));
$('generate-pin').addEventListener('click', run(async () => {
  const { pin, expires } = await api.pin();
  $('pin-value').value = pin;
  $('pair-code').hidden = false;
  $('pin-value').focus();
  $('pin-value').select();
  setTimeout(() => {
    if ($('pin-value').value === pin) events['pin-cleared']();
  }, Math.max(0, expires - Date.now()));
}));
$('refresh').addEventListener('click', run(() => api.list()));
$('copy-local-id').addEventListener('click', run(async () => {
  await api.copyDeviceId();
  notice('已复制本机设备 ID。');
}));
$('add-device').addEventListener('click', () => showLocalDeviceForm());
$('cancel-local-device').addEventListener('click', () => { $('local-device-form').hidden = true; });
$('local-device-form').addEventListener('submit', run(async (event) => {
  event.preventDefault();
  profile.hiddenDevices = await api.saveDevice({ peer: $('local-device-peer').value.trim(), name: $('local-device-name').value });
  $('local-device-form').hidden = true;
  groupFilter = 'all';
  renderDevices();
}));
$('network-proxy').addEventListener('click', run(async () => {
  signalingProxyEditor ??= makeSignalingProxyEditor({ get: api.signalingProxy, test: api.testSignalingProxy,
    origin: () => profile?.name ? profile.origin : $('server').value.trim(), onError: errorMessage });
  await signalingProxyEditor.open();
}));
  $('host-tcp-mappings').addEventListener('click', run(() => getTcpMappingUi().openHost()));
$('host-virtual-displays').addEventListener('click', run(() => getVirtualDisplayUi().openHost()));
$('allow-virtual-display').addEventListener('change', run(async () => {
  const checkbox = $('allow-virtual-display');
  try {
    profile.virtualDisplayAllowed = await api.setVirtualDisplayAllowed(checkbox.checked);
    checkbox.checked = profile.virtualDisplayAllowed;
  } catch (error) {
    checkbox.checked = profile.virtualDisplayAllowed === true;
    throw error;
  }
}));
$('headless-virtual-display').addEventListener('change', run(async () => {
  const checkbox = $('headless-virtual-display');
  try {
    profile.headlessVirtualDisplay = await api.setHeadlessVirtualDisplay(checkbox.checked);
    checkbox.checked = profile.headlessVirtualDisplay;
  } catch (error) {
    checkbox.checked = profile.headlessVirtualDisplay === true;
    throw error;
  }
}));
$('allow-virtual-gamepad').addEventListener('change', run(async () => {
  const checkbox = $('allow-virtual-gamepad');
  try {
    profile.virtualGamepadAllowed = await api.setVirtualGamepadAllowed(checkbox.checked);
    checkbox.checked = profile.virtualGamepadAllowed;
    if (profile.virtualGamepadAllowed) {
      const probed = await api.gamepadProbe().catch(() => ({ driverInstalled: false }));
      if (!probed?.driverInstalled) notice('未检测到 ViGEmBus 虚拟手柄驱动，请在被控电脑安装 ViGEmBus 后使用。');
    }
    if (current?.role === 'host') syncGamepadSession(current, !profile.virtualGamepadAllowed);
  } catch (error) {
    checkbox.checked = profile.virtualGamepadAllowed === true;
    throw error;
  }
}));
$('allow-disk-mount').addEventListener('change', run(async () => {
  const checkbox = $('allow-disk-mount');
  try {
    profile.diskMountAllowed = await api.setDiskMountAllowed(checkbox.checked);
    checkbox.checked = profile.diskMountAllowed;
    if (profile.diskMountAllowed) {
      const probed = await api.diskMountProbe().catch(() => ({ available: false }));
      if (!probed?.available) notice('未检测到 Dokan2 驱动，请先安装 Dokan Library 2.x 后使用磁盘挂载。');
    }
  } catch (error) {
    checkbox.checked = profile.diskMountAllowed === true;
    throw error;
  }
}));
$('session-disk-mount').addEventListener('click', () => {
  if (current?.role === 'controller' && current.diskMount?.live) getDiskMountUi().open();
});
$('allow-wol-relay').addEventListener('change', run(async () => {
  const checkbox = $('allow-wol-relay');
  try {
    profile.wolRelayAllowed = await api.setWolRelayAllowed(checkbox.checked);
    checkbox.checked = profile.wolRelayAllowed;
  } catch (error) {
    checkbox.checked = profile.wolRelayAllowed === true;
    throw error;
  }
}));
$('wol-diagnostics-btn').addEventListener('click', run(async () => {
  notice('正在检测本机 WoL 网络唤醒环境…');
  const diag = await api.wolDiagnostics();
  const lines = [];
  lines.push(`已识别物理网卡 MAC：${diag.macs?.length ? diag.macs.map((m) => `${m.name}(${m.mac})`).join('、') : '未检测到'}`);
  lines.push(`Windows 快速启动（建议关闭）：${diag.fastStartupEnabled === true ? '已开启（可能阻止 S5 关机唤醒）' : diag.fastStartupEnabled === false ? '已关闭（正常）' : '未读取到'}`);
  if (diag.adapters?.length) {
    for (const a of diag.adapters) {
      lines.push(`网卡 ${a.name}：魔术包唤醒 ${a.wakeOnMagicPacket ? '已启用' : '未启用'}`);
    }
  }
  notice(lines.join(' ｜ '));
}));
$('service-status-btn').addEventListener('click', run(async () => {
  const status = await api.serviceStatus();
  notice(status.detail);
}));
let privacyWallpaperBusy = false;
function renderPrivacyWallpaper(error = '') {
  const hasWallpaper = profile?.privacyWallpaperSet === true;
  $('privacy-wallpaper-status').textContent = error || (hasWallpaper
    ? '已设置本机壁纸，下次开启防窥时生效。'
    : '本机防窥显示纯黑。');
  $('privacy-wallpaper-choose').disabled = privacyWallpaperBusy;
  $('privacy-wallpaper-clear').disabled = privacyWallpaperBusy || !hasWallpaper;
}

$('privacy-settings-btn').addEventListener('click', () => {
  if (clientLocked()) return;
  $('privacy-auto-mute').checked = profile?.privacySettings?.autoMute === true;
  $('privacy-auto-start').checked = profile?.privacySettings?.autoStart === true;
  renderPrivacyWallpaper();
  $('privacy-settings-dialog').showModal();
});
for (const action of ['choose', 'clear']) {
  $(`privacy-wallpaper-${action}`).addEventListener('click', async () => {
    if (privacyWallpaperBusy || clientLocked()) return;
    privacyWallpaperBusy = true;
    renderPrivacyWallpaper();
    let error = '';
    try {
      const configured = await api.privacyWallpaper(action);
      if (typeof configured === 'boolean') profile.privacyWallpaperSet = configured;
    } catch (failure) {
      error = errorMessage(failure);
    } finally {
      privacyWallpaperBusy = false;
      renderPrivacyWallpaper(error);
    }
  });
}
$('privacy-settings-close').addEventListener('click', () => $('privacy-settings-dialog').close());
$('privacy-settings-form').addEventListener('submit', run(async (event) => {
  event.preventDefault();
  profile.privacySettings = await api.privacySettings({
    autoMute: $('privacy-auto-mute').checked,
    autoStart: $('privacy-auto-start').checked
  });
  $('privacy-settings-dialog').close();
  notice('已保存防窥屏设置。');
}));
$('win-ball-toggle').addEventListener('click', () => { $('win-ball-menu').hidden = !$('win-ball-menu').hidden; });
$('win-ball-mini').addEventListener('click', () => invokeLocalShortcut('mini'));
$('win-ball-fullscreen').addEventListener('click', () => invokeLocalShortcut('fullscreen'));
$('win-ball-privacy').addEventListener('click', () => invokeLocalShortcut('privacy'));
$('win-ball-pointer').addEventListener('click', () => invokeLocalShortcut('pointerLock'));
$('win-ball-hide').addEventListener('click', () => invokeLocalShortcut('hideAllWindows'));
$('win-ball-disconnect').addEventListener('click', () => invokeLocalShortcut('disconnect'));
$('session-virtual-displays').addEventListener('click', () => {
  if (current?.role === 'controller' && canControl(current)) getVirtualDisplayUi().openSession();
});
$('session-tcp-mappings').addEventListener('click', () => {
  if (current?.role === 'controller' && current.tcpMap?.live) getTcpMappingUi().openSession();
});
$('toggle-fullscreen').addEventListener('click', run(async () => {
  if (current?.fileOnly) return;
  if (document.fullscreenElement) await document.exitFullscreen();
  else await $('primary-viewport').requestFullscreen();
}));
$('toggle-view-only').addEventListener('click', () => {
  const call = current;
  if (!call || call.role !== 'controller' || !call.permissions.includes('input') || call.screenModePending) return;
  setViewingMode(call, !call.viewOnlyOverride);
  void showPath(call);
});
$('disconnect').addEventListener('click', run(disconnectForegroundCall));
$('cancel-recovery').addEventListener('click', run(async () => {
  if (!clearReconnectingCall()) return;
  notice('已取消重连。');
  await api.close();
}));
$('save-audio-mode').addEventListener('click', run(async () => {
  const device = pendingPeer;
  if (!device?.remembered) return;
  const saved = await api.audioMode({ peer: device.id, audioMode: $('connection-audio-mode').value });
  if (pendingPeer !== device) return;
  $('connection-audio-mode').value = saved;
  notice('已保存此设备的声音设置。');
}));
$('cancel-pair').addEventListener('click', () => {
  $('pair-form').hidden = true;
  $('peer-pin').value = '';
  pendingPeer = undefined;
});
$('pair-form').addEventListener('submit', run(async (event) => {
  event.preventDefault();
  notice('');
  if (!pendingPeer) return;
  const requested = ['view', ...Object.keys(permissionLabels).filter((permission) => $('permit-' + permission).checked)];
  const pin = $('peer-pin').value.trim();
  if (!pin && requested.some((permission) => !(pendingPeer.authorizedPermissions || pendingPeer.permissions)?.includes(permission))) {
    notice('增加权限需要被控电脑生成的新配对码。');
    return;
  }
  await startController(pendingPeer, pin, requested, $('connection-audio-mode').value);
}));
$('send-clipboard').addEventListener('click', run(async () => {
  const call = current;
  if (!call || !canUseClipboard(call)) return;
  const revision = call.clipboardRevision;
  const value = await api.clipboardRead(call.id);
  if (typeof value !== 'string' || !canUseClipboard(call) || revision !== call.clipboardRevision) return;
  if (sendData(call, { type: 'clipboard', text: value })) notice('已发送文本剪贴板。');
}));
$('send-clipboard-image').addEventListener('click', run(async () => {
  await current?.imageClipboard?.sendFromClipboard();
}));
$('send-file').addEventListener('click', run(async () => {
  const call = current;
  if (call && !call.viewOnlyOverride && (!call.fileOnly || call.rtc.connectionState === 'connected')) await call.files?.choose();
}));
$('host-drop-window').addEventListener('click', run(() => api.toggleHostDropWindow(true)));
$('open-parallel-files').addEventListener('click', run(async () => {
  const peerId = current?.peer;
  if (!peerId || currentFileCall) return;
  const target = devices.find((device) => device.id === peerId);
  if (!target) return;
  await startController(target, '', ['files']);
}));
$('parallel-send-file').addEventListener('click', run(async () => {
  if (currentFileCall?.rtc.connectionState === 'connected') await currentFileCall.files?.choose();
}));
$('parallel-send-folder').addEventListener('click', run(async () => {
  if (currentFileCall) await currentFileCall.files?.chooseFolder();
}));
$('parallel-cancel-folder').addEventListener('click', run(async () => {
  await currentFileCall?.files?.cancelFolder();
}));
$('parallel-browse-files').addEventListener('click', () => {
  const call = currentFileCall;
  if (!call?.files?.browseAvailable()) return;
  remoteFolderBrowser ??= createRemoteFolderBrowser({
    list: (owner, folder, filter, offset) => owner.files.browseList(folder, filter, offset),
    download: (owner, entry) => owner.files.browseDownload(entry),
    canPreview: (owner, entry) => owner.files.canPreview(entry),
    preview: (owner, entry, progress) => owner.files.preview(entry, progress),
    cancelPreview: (owner) => owner.files.cancelPreview(),
    cancel: (owner) => owner.files.browseCancel(),
    releaseInput,
    accepted: (owner) => {
      if (currentFileCall === owner) $('parallel-file-status').textContent = '请确认保存位置。';
      else if (current === owner) $('file-status').textContent = '请确认保存位置。';
    }
  });
  remoteFolderBrowser.open(call);
});
$('parallel-disconnect').addEventListener('click', run(() => currentFileCall ? api.close(currentFileCall.id) : undefined));
$('browse-remote-files').addEventListener('click', () => {
  const call = current;
  if (!call?.files?.browseAvailable() || call.mini || call.miniTransition) return;
  remoteFolderBrowser ??= createRemoteFolderBrowser({
    list: (owner, folder, filter, offset) => owner.files.browseList(folder, filter, offset),
    download: (owner, entry) => owner.files.browseDownload(entry),
    canPreview: (owner, entry) => owner.files.canPreview(entry),
    preview: (owner, entry, progress) => owner.files.preview(entry, progress),
    cancelPreview: (owner) => owner.files.cancelPreview(),
    cancel: (owner) => owner.files.browseCancel(),
    releaseInput,
    accepted: (owner) => {
      if (current === owner) $('file-status').textContent = '请确认保存位置。';
    }
  });
  remoteFolderBrowser.open(call);
});
$('send-folder').addEventListener('click', run(async () => {
  if (current && !current.viewOnlyOverride) await current.files?.chooseFolder();
}));
$('cancel-folder').addEventListener('click', run(async () => {
  await current?.files?.cancelFolder();
}));
function canDropFile(call) {
  return call && !call.viewOnlyOverride && !call.mini && !call.miniTransition &&
    call.rtc.connectionState === 'connected' &&
    call.files?.canDrop() === true;
}
sessionSection.addEventListener('dragover', (event) => {
  if (!event.isTrusted || !event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  const allowed = canDropFile(current) === true;
  event.dataTransfer.dropEffect = allowed ? 'copy' : 'none';
  sessionSection.classList.toggle('file-drop-active', allowed);
});
sessionSection.addEventListener('dragleave', (event) => {
  if (!sessionSection.contains(event.relatedTarget)) sessionSection.classList.remove('file-drop-active');
});
window.addEventListener('drop', () => sessionSection.classList.remove('file-drop-active'));
api.onFileDrop(run(async (selection) => {
  const call = current;
  if (canDropFile(call)) await call.files.drop(selection);
}));
$('quality-form').addEventListener('submit', (event) => {
  event.preventDefault();
  submitQualityForm(current);
});
$('quality-use-preset').addEventListener('click', () => switchQualityMode(false));
$('quality-use-custom').addEventListener('click', () => switchQualityMode(true));
$('quality-preset').addEventListener('change', () => submitQualityForm(current));
$('quality-bitrate').addEventListener('input', () => {
  const state = current?.qualityControl;
  if (!state?.customMode || !state.maxCustomBitrateKbps) return;
  state.customBitrateKbps = customBitrateAt(Number($('quality-bitrate').value), state.maxCustomBitrateKbps);
  showCustomBitrate(state.customBitrateKbps);
});
$('quality-bitrate').addEventListener('change', () => submitQualityForm(current));
$('quality-reset').addEventListener('click', () => {
  const call = current;
  const state = call?.qualityControl;
  if (!state) return;
  const preference = { ...autoQuality, lastPreset: 'auto', lastCustomBitrateKbps: state.customBitrateKbps };
  if (requestControllerQuality(call, preference, true)) showQualitySelection(call, autoQuality, preference);
});

void api.encoderPreference().then(profile => {
  if (profile && !h264EncodingResults.has(profile)) h264EncodingResults.set(profile, true);
}).catch(() => {});

api.onEvent((packet) => {
  if (Object.hasOwn(events, packet.type)) run(events[packet.type])(packet);
});
fetchProfile().then(async () => {
  void loadRemoteFolderConfig();
  renderDevices();
  if (!profile.ready) showConnection(false, profile.name ? '正在连接服务器' : '尚未登记');
  await takeDeviceShortcut();
  await api.list();
  await api.cliReady();
}).catch((error) => notice(errorMessage(error)));
