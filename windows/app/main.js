'use strict';

const { app, BrowserWindow, clipboard, desktopCapturer, dialog, globalShortcut, ipcMain, Menu, nativeImage, Notification, powerMonitor, powerSaveBlocker, protocol, safeStorage, screen, sharedTexture, shell, Tray } = require('electron');
const { createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign, timingSafeEqual, verify } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn, spawnSync } = require('node:child_process');
const { createInterface } = require('node:readline');
const { pathToFileURL } = require('node:url');
const WebSocket = require('ws');
const { FileTransfer } = require('./file-transfer');
const { encoderCache } = require('./encoder-cache');
const { validateKeyboardMap } = require('./keyboard-map');
const { createClipboardImages } = require('./clipboard-image');
const { isFileOnly, isTcpOnly, isDataOnly, sessionPermissions, hasFileOnlySdp } = require('./session-permissions');
const { candidateScope, isDirectUdpCandidate, isRelayUdpCandidate, partitionDescription } = require('./ice-candidates');
const { admitIceRestart } = require('./ice-restart');
const { acceptsSeparateAudio, hasSeparateAudio, receivesAudio, validateAudioMode, matchesAudioOffer, confirmedSeparateAudio } = require('./media-streams');
const { isTrackpadDelta, TRACKPAD_HISTORY_MAX } = require('./motion-input');
const { stunServers, requestOptions, postEnrollment, checkSignalHealth } = require('./network');
const { checkRelease, installPortableRelease, cleanupUpdate } = require('./app-update');
const { readProxy, publicProxy, resolveSignalProxy } = require('./signaling-proxy');
const { getHostMacs, normalizeMac, sendMagicPacket, diagnoseWol } = require('./wol');
const { canonicalPeer, parseShortcutArguments, shortcutArgument, shortcutFilename, writeDeviceShortcut } = require('./device-shortcut');
const { HOST_APPS_LIMIT, isHostAppId, isExecutablePath, appLabel, hostApplications, publicApplications,
  newHostApplication, prepareApplication } = require('./host-apps');
const { openDisplayModeGuardian, isDisplayModeSize, screenModeCatalog } = require('./display-modes');
const { validMiniOpacity, enterMiniWindow, restoreMiniWindow } = require('./mini-window');
const { verifiedQuality, autoQuality, startupVideoQuality, confirmedStartupQuality, verifiedHdrRequest, videoQualityChoice, updateVideoQualityChoice,
  maxCustomBitrateKbps, customBitrateCapability, verifiedQualityPreference, hdrFrameSize, hdrStreamSettings } = require('./video-quality');
const { readLocalShortcuts, validateLocalShortcuts } = require('./local-shortcuts');
const { createClientLock } = require('./client-lock');
const { readRemoteFolderConfig, publicRemoteFolderConfig, verifyRemoteFolder, createRemoteFolderBrowser } = require('./remote-folder-storage');
const { scheme: remoteMediaScheme, createPreviewMedia } = require('./remote-media-preview');
const { inkId, inkDisplay, validInkPoints, createInkOverlay } = require('./view-ink-overlay');
const { cliResult, startCliBridge } = require('./cli');
const { openOutputMuteGuardian } = require('./output-mute');
const { createTcpMapSession, createTcpMapping, readTcpMappings, tcpMappingId } = require('./tcp-mapping');
const { validVirtualMonitorSpec, canAddVirtualMonitor, probeVirtualDisplayDriver, openVirtualDisplayGuardian } = require('./virtual-display');
const { probeGamepadDriver, parseGamepadFrame, isNewGamepadSequence, openGamepadGuardian } = require('./gamepad');
const { probeDiskMount, createDiskMountSession } = require('./disk-mount');
const { openNativeCapture, prepareNativeDesktop } = require('./native-capture');
const { startHdrMedia, prepareHdrMedia } = require('./hdr-media');
const { mergeWebRtcFieldTrials } = require('./webrtc-field-trials');

protocol.registerSchemesAsPrivileged([{ scheme: remoteMediaScheme, privileges: { standard: true, secure: true, stream: true } }]);

const APP_ICON = path.join(__dirname, 'app-icon.ico');
const DISPLAY_URI = pathToFileURL(path.join(__dirname, 'index.html')).href;
const CLIENT_LOCK_PAGE = path.join(__dirname, 'client-lock-window.html');
const CLIENT_LOCK_URI = pathToFileURL(CLIENT_LOCK_PAGE).href;
const PREVIEW_WINDOW_URI = pathToFileURL(path.join(__dirname, 'preview-window.html')).href;
const HOST_DROP_PAGE = path.join(__dirname, 'host-drop-window.html');
const HOST_DROP_URI = pathToFileURL(HOST_DROP_PAGE).href;
const PUBLIC_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const PAPERTRAIL_MS = 2 * 60 * 1000;
const SIGNALING_RECOVERY_MS = 30_000;
const DISPLAY_CAPTURE_MS = 10_000;
const recoverableSocketCodes = new Set([1001, 1006, 1011, 1012, 1013]);
const idPattern = /^[A-Za-z0-9_-]{43}$/;
const sessionPattern = /^[A-Za-z0-9_-]{16,64}$/;
const previewInputToken = /^[0-9a-f]{32}$/;
const kinds = new Set(['offer', 'answer', 'candidate', 'close', 'wol', 'wol-result']);
const deviceShortcutsSupported = app.isPackaged && process.platform === 'win32';
const PREVIEW_FRAME_PATTERN = /^remote-preview(?:-[0-3])?$/;

let win;
const previewWindows = new Map();
let bossHidden = false;
let bossShortcutAccelerator = null;
let hostDropWindow;
let tray;
let privacyScreen;
let privacyCurtainClosing;
let hostOutputMute;
let hostGamepad;
let virtualDisplayGuardian;
let virtualDisplayState = { driverInstalled: false, maxSlots: 4, superTakeover: false, monitors: [] };
let superScreenSlot = null;
let wirelessDisplaySlot = null;
let headlessVirtualSlot = null;
let powerBlockerId = null;
let profile;
let privateKey;
let ws;
let signalingRttMs;
let signalConnectRevision = 0;
let ready = false;
let stopping = false;
let quitting = false;
let availableUpdate;
let updating = false;
let reconnect;
let allowHosting = false;
let hostingPaused = false;
let windowsSessionLocked = false;
let selectedDisplay;
let hostCode;
let clientLockPrompt;
let clientLockRevision = 0;
let active;
let activeFileSession;
let cliDeviceQuery;
let cliFailure;
let cliRendererReady = false;
let stopCliBridge;
let controllerRecovery;
let hostRecovery;
let inputHelper;
let inputDrain;
let pendingMouseUpgrade;
let startupAdminMouse;
let startupAdminMouseConsent;
let startupAdminMouseAttempted = false;
let protectedDialogActive = false;
let localFilePickerActive = false;
let displayModeConsentActive = false;
let displayModeOwner;
let displayModeLockPending = false;
let miniWindow;
let clipboardWatcher;
let lastObservedClipboard = '';
let pendingDeviceShortcut = deviceShortcutsSupported ? parseShortcutArguments(process.argv.slice(1)) : null;
const seenOffers = new Map();
// Login has no desktop permissions and never occupies the active session slot.
const deviceLogins = new Map();
let desktopStandby;
const clientLock = createClientLock({
  read: () => profile?.clientLock,
  save(value) {
    const updated = { ...profile };
    if (value === undefined) delete updated.clientLock;
    else updated.clientLock = value;
    const changesLock = Boolean(profile?.clientLock?.locked) !== Boolean(value?.locked);
    persistProfile(updated);
    profile = updated;
    if (changesLock) clientLockRevision++;
  }
});
function findSession(id) {
  if (!id) return undefined;
  if (active?.id === id) return active;
  if (activeFileSession?.id === id) return activeFileSession;
  return undefined;
}
const transfers = new FileTransfer(() => win, (id) => {
  const session = findSession(id);
  if (ready && session && !session.secureDesktop && (session.authorized || session.authenticated) && session.permission.includes('files')) {
    return JSON.stringify([profile.origin, profile.id, session.peer]);
  }
}, showProtectedDialog);
const remoteMedia = createPreviewMedia(canReceiveRemotePreview);
function fileTransferPaused(id) {
  const session = findSession(id);
  return Boolean(session && !session.fileOnly && session.viewOnlyOverride === true);
}

function closeHostDropWindow() {
  if (hostDropWindow && !hostDropWindow.isDestroyed()) {
    try { hostDropWindow.destroy(); } catch {}
  }
  hostDropWindow = undefined;
}

function toggleHostDropWindow(open) {
  if (!open) {
    closeHostDropWindow();
    return false;
  }
  const hostSession = (active?.role === 'host' && active.permission.includes('files')) ? active :
    (activeFileSession?.role === 'host' && activeFileSession.permission.includes('files')) ? activeFileSession : null;
  if (!hostSession || !ready) return false;
  if (hostDropWindow && !hostDropWindow.isDestroyed()) {
    hostDropWindow.show();
    hostDropWindow.focus();
    return true;
  }
  const dropWin = new BrowserWindow({
    title: '拖入发送文件', width: 260, height: 140, resizable: false, minimizable: false, maximizable: false,
    alwaysOnTop: true, skipTaskbar: false, frame: false, backgroundColor: '#141c2b',
    webPreferences: {
      preload: path.join(__dirname, 'host-drop-window-preload.js'),
      contextIsolation: true, nodeIntegration: false, sandbox: true, devTools: false
    }
  });
  dropWin.setMenu(null);
  dropWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  dropWin.webContents.on('will-navigate', (event) => event.preventDefault());
  dropWin.on('closed', () => { if (hostDropWindow === dropWin) hostDropWindow = undefined; });
  dropWin.loadFile(HOST_DROP_PAGE).catch(() => {});
  hostDropWindow = dropWin;
  return true;
}

function remoteFolderConfig() {
  return publicRemoteFolderConfig(profile?.remoteFolder);
}

function closeRemoteFolderScope(session) {
  const scope = session?.remoteFolderScope;
  if (!scope) return;
  session.remoteFolderScope = undefined;
  scope.cancel.abort();
  const fileId = transfers.cancelRemoteFolderOffer(session.id, scope.cancel.signal);
  if (fileId) announce('remote-folder-offer-canceled', { id: session.id, fileId });
}

function saveRemoteFolder(config) {
  const updated = { ...profile };
  if (config) updated.remoteFolder = config;
  else delete updated.remoteFolder;
  persistProfile(updated);
  profile = updated;
  closeRemoteFolderScope(active);
  const state = remoteFolderConfig();
  announce('remote-folder-config', state);
  return state;
}

async function chooseRemoteFolder() {
  const revision = clientLockRevision;
  const signal = AbortSignal.timeout(120_000);
  const config = await showProtectedDialog(async () => {
    const selected = await dialog.showOpenDialog(win, {
      title: '选择远程浏览目录', properties: ['openDirectory', 'dontAddToRecent']
    });
    if (selected.canceled || selected.filePaths.length !== 1 || signal.aborted) return null;
    requireUnlockedSettings(revision);
    const folder = await verifyRemoteFolder(inputHelperPath(), selected.filePaths[0], signal);
    const confirmation = await dialog.showMessageBox(win, {
      type: 'question', title: '允许远程浏览目录', message: `允许已授权的设备浏览、预览和下载「${path.basename(folder.path)}」中的文件？`,
      detail: '仅限已授权文件传输的设备。该功能不允许远程写入、删除或重命名。',
      buttons: ['取消', '允许只读共享'], noLink: true, defaultId: 0, cancelId: 0, signal
    });
    if (confirmation.response !== 1 || signal.aborted) return null;
    const current = await verifyRemoteFolder(inputHelperPath(), folder.path, signal);
    if (current.dev !== folder.dev || current.ino !== folder.ino) throw Error('所选目录在确认后发生变化。');
    return current;
  }, signal);
  if (!config || signal.aborted) return remoteFolderConfig();
  requireUnlockedSettings(revision);
  return saveRemoteFolder(config);
}

function canBrowseRemoteFolder(session) {
  return Boolean(ready && session && (active === session || activeFileSession === session) && session.role === 'host' && session.authorized && session.established &&
    allowHosting && !hostingPaused && !clientLockPrompt && !session.restartPending && !session.viewOnlyOverride &&
    session.permission.includes('files') && profile.trustedControllers[session.peer]?.permissions?.includes('files'));
}

function canReceiveRemotePreview(id) {
  const session = findSession(id);
  return Boolean(ready && session?.id === id && session.role === 'controller' && session.authenticated &&
    session.remoteFolderRouteVerified && !session.restartPending && !session.viewOnlyOverride &&
    session.permission.includes('files') && rememberedPermissions(session.peer, ['files']));
}

function closeRemotePreview(id, fileId) {
  remoteMedia.close(id, fileId);
  return transfers.closeReceivePreview(id, fileId);
}

function setRemoteFolderRoute({ id, verified, generation, sequence } = {}) {
  const session = findSession(id);
  const controller = session?.role === 'controller';
  if (!session || session.id !== id || !(controller ? session.authenticated : session.authorized) || !session.permission.includes('files') ||
      generation !== ((controller ? session.miniRouteGeneration : session.appRouteGeneration) || 0) ||
      typeof verified !== 'boolean' || !Number.isSafeInteger(sequence) ||
      sequence <= (session.remoteFolderRouteSequence || 0)) return false;
  session.remoteFolderRouteSequence = sequence;
  if (controller) {
    session.remoteFolderRouteVerified = verified;
    session.remoteFolderRouteVerified = canReceiveRemotePreview(id);
    if (!session.remoteFolderRouteVerified) void closeRemotePreview(id).catch(() => {});
  } else {
    session.remoteFolderRouteVerified = verified && canBrowseRemoteFolder(session);
    if (!session.remoteFolderRouteVerified) closeRemoteFolderScope(session);
  }
  return verified ? session.remoteFolderRouteVerified : true;
}

function remoteFolderScope(session) {
  if (!canBrowseRemoteFolder(session) || !session.remoteFolderRouteVerified) return null;
  if (session.remoteFolderScope) return session.remoteFolderScope;
  const config = readRemoteFolderConfig(profile.remoteFolder);
  if (!config) return null;
  const cancel = new AbortController();
  const browser = createRemoteFolderBrowser(config, inputHelperPath(), cancel.signal);
  return session.remoteFolderScope = { cancel, browser, busy: false };
}

async function runRemoteFolderOperation(id, operation) {
  const session = findSession(id);
  if (!session || session.id !== id) return null;
  const scope = remoteFolderScope(session);
  if (!scope || scope.busy) return null;
  scope.busy = true;
  try {
    const result = await operation(scope);
    return canBrowseRemoteFolder(session) && session.remoteFolderRouteVerified && session.remoteFolderScope === scope ? result : null;
  } catch {
    // Native path and errors can contain host filesystem details.
    return null;
  } finally {
    scope.busy = false;
  }
}

function clipboardSession(id) {
  const session = active;
  if (!clientLockPrompt && ready && session?.id === id && !session.secureDesktop && (session.authenticated || session.authorized) &&
      !session.viewOnlyOverride && session.permission.includes('clipboard')) return session;
}

const clipboardImages = createClipboardImages({
  clipboard, nativeImage,
  authorizedSession: clipboardSession,
  suspendInput: (signal) => {
    active?.appLaunch?.controller.abort();
    return !protectedDialogActive && drainInputForConsent(signal);
  },
  confirmSend(signal) {
    return confirmClipboardImage({
      title: '确认发送剪贴板图片', message: '允许读取本机剪贴板图片并发送给远程设备？',
      detail: '确认后立即读取本机当前剪贴板。', approval: '发送图片', signal
    });
  },
  confirmReceive({ width, height }, signal) {
    return confirmClipboardImage({
      title: '确认接收剪贴板图片', message: '允许远程设备写入剪贴板图片？',
      detail: `图片尺寸 ${width} × ${height}，确认后会替换本机剪贴板内容。`, approval: '写入剪贴板', signal
    });
  }
});

async function showProtectedDialog(select, signal = new AbortController().signal) {
  if (!win || win.isDestroyed() || clientLockPrompt || protectedDialogActive || clipboardImages.prompting() || signal.aborted) return null;
  protectedDialogActive = true;
  active?.appLaunch?.controller.abort();
  try {
    if (!await drainInputForConsent(signal) || signal.aborted) return null;
    return await select();
  } finally {
    protectedDialogActive = false;
  }
}

async function showLocalFilePicker(select) {
  if (localFilePickerActive) return null;
  const signal = AbortSignal.timeout(180_000);
  localFilePickerActive = true;
  try {
    return await showProtectedDialog(() => select(signal), signal);
  } finally {
    localFilePickerActive = false;
  }
}

async function confirmClipboardImage({ title, message, detail, approval, signal }) {
  if (!win || win.isDestroyed()) return false;
  const promptSignal = AbortSignal.any([signal, AbortSignal.timeout(40_000)]);
  const result = await dialog.showMessageBox(win, {
    type: 'question', title, message, detail,
    buttons: ['拒绝', approval], defaultId: 0, cancelId: 0, noLink: true,
    signal: promptSignal
  });
  return result.response === 1 && !promptSignal.aborted;
}

function stopClipboardWatcher() {
  if (clipboardWatcher) {
    clearInterval(clipboardWatcher);
    clipboardWatcher = undefined;
  }
}

function startClipboardWatcher(session) {
  stopClipboardWatcher();
  if (!session || clipboardSession(session.id) !== session) return;
  try { lastObservedClipboard = clipboard.readText().slice(0, 32768); } catch { lastObservedClipboard = ''; }
  clipboardWatcher = setInterval(() => {
    if (clipboardSession(session.id) !== session) {
      stopClipboardWatcher();
      return;
    }
    try {
      const currentText = clipboard.readText().slice(0, 32768);
      if (currentText && currentText !== lastObservedClipboard) {
        lastObservedClipboard = currentText;
        announce('clipboard-changed', { id: session.id, text: currentText });
      }
    } catch {}
  }, 1200);
}

function setSessionViewOnly({ id, enabled }) {
  const session = active;
  if (!ready || !session || session.id !== id || typeof enabled !== 'boolean') return false;
  const scopes = session.role === 'controller' && !session.authenticated ? session.requested : session.permission;
  if (!scopes.includes('input')) return false;
  if (Boolean(session.viewOnlyOverride) === enabled) return true;
  session.viewOnlyOverride = enabled;
  if (enabled) {
    stopClipboardWatcher();
    clipboardImages.cancel(id);
    if (session.role === 'host') {
      clearSessionAppsRoute(session);
      closeTcpMapping(session, true);
      closeDiskMount(session, true);
      stopHostGamepad(session);
      if (hostOutputMute?.remote) releaseHostOutputMute(session);
      session.remoteFolderRouteVerified = false;
      closeRemoteFolderScope(session);
      revokePreviewInput(session);
      stopInput();
    } else {
      closeTcpMapping(session, true);
      closeDiskMount(session, true);
      session.remoteFolderRouteVerified = false;
      void closeRemotePreview(session.id).catch(() => {});
    }
  } else {
    if (session.role === 'host') closeHostInk(session, true);
    startClipboardWatcher(session);
  }
  return true;
}

function serviceHelperPath() {
  const source = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', 'build');
  return path.join(source, 'uu-remote-service.exe');
}

function windowsSignInPassword(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= 128 && !value.includes('\0');
}

function runWindowsSignIn(command, password) {
  const helper = serviceHelperPath();
  if (process.env.UU_QA_DIR || !fs.existsSync(helper)) return Promise.resolve(false);
  const input = password === undefined ? null : Buffer.from(password, 'utf16le');
  return new Promise((resolve) => {
    const child = execFile(helper, [command], { windowsHide: true, timeout: 3500 }, (error) => {
      input?.fill(0);
      resolve(!error);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? undefined);
  });
}

function queryUnattendedServiceStatus() {
  if (process.env.UU_QA_DIR) return Promise.resolve({ installed: false, running: false, detail: 'QA 模式' });
  const sys32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  return new Promise((resolve) => {
    execFile(path.join(sys32, 'sc.exe'), ['query', 'UuRemoteService'], { windowsHide: true, timeout: 3000 }, (error, stdout) => {
      if (error || !stdout) {
        return resolve({ installed: false, running: false, detail: '未安装（可管理员运行 install-service.ps1 安装）' });
      }
      const running = /STATE\s*:\s*\d+\s+RUNNING/i.test(stdout);
      resolve({ installed: true, running, detail: running ? 'Ctrl+Alt+Del 辅助服务运行中' : 'Ctrl+Alt+Del 辅助服务已安装但未启动' });
    });
  });
}

function executePowerAction(action) {
  if (!['lock', 'restart', 'shutdown', 'cad'].includes(action)) throw Error('不支持的电源操作。');
  if (process.env.UU_QA_DIR) {
    fs.appendFileSync(path.join(process.env.UU_QA_DIR, 'power.jsonl'), JSON.stringify({ at: Date.now(), action }) + '\n');
    return true;
  }
  if (action === 'cad') {
    const svc = serviceHelperPath();
    if (!fs.existsSync(svc)) return Promise.resolve(false);
    return new Promise((resolve) => execFile(svc, ['--send-cad'], { windowsHide: true, timeout: 3500 }, (error) => resolve(!error)));
  }
  const sys32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const binary = action === 'lock' ? inputHelperPath() : path.join(sys32, 'shutdown.exe');
  const args = action === 'lock' ? ['--lock-screen'] :
    [action === 'restart' ? '/r' : '/s', '/t', '5', '/c', action === 'restart' ? '远程桌面请求重启电脑' : '远程桌面请求关闭电脑'];
  return new Promise((resolve) => execFile(binary, args, { windowsHide: true, timeout: 3500 }, (error) => resolve(!error)));
}

function allDisplaysInfo() {
  return screen.getAllDisplays().map((display, index) => {
    const [, , width, height] = physicalDisplayBounds(display);
    return {
      id: String(display.id),
      label: display.label || '显示器 ' + (index + 1),
      width,
      height,
      dipWidth: display.size.width,
      dipHeight: display.size.height,
      scaleFactor: Number.isFinite(display.scaleFactor) && display.scaleFactor >= 0.5 && display.scaleFactor <= 4
        ? display.scaleFactor : 1
    };
  });
}

function updatePowerSaveBlocker() {
  const shouldPrevent = Boolean(profile?.preventSleep) && allowHosting && !hostingPaused;
  if (shouldPrevent && powerBlockerId === null) {
    try { powerBlockerId = powerSaveBlocker.start('prevent-display-sleep'); } catch { powerBlockerId = null; }
  } else if (!shouldPrevent && powerBlockerId !== null) {
    try { if (powerSaveBlocker.isStarted(powerBlockerId)) powerSaveBlocker.stop(powerBlockerId); } catch {}
    powerBlockerId = null;
  }
}

function disablePrivacyScreen() {
  const owner = privacyScreen;
  if (!owner) return;
  privacyScreen = undefined;
  if (owner.shortcut) {
    try { globalShortcut.unregister('CommandOrControl+Alt+Shift+P'); } catch {}
  }
  if (owner.outputMute && owner.outputMute === hostOutputMute) releaseHostOutputMute(owner.session);
  if (!owner.curtain) return;
  owner.curtain.stop();
  privacyCurtainClosing = owner.curtain.closed.finally(() => { privacyCurtainClosing = undefined; });
  return privacyCurtainClosing;
}

function canShareScreen(session = active, maintainCapture = false) {
  return ready && allowHosting && (!hostingPaused || (maintainCapture && session?.secureDesktop === true)) &&
    session === active && session?.role === 'host' &&
    session.authorized && session.permission.includes('view');
}

function stopSessionCapture(session, failed = false) {
  session.preparedCapture?.stop();
  session.preparedCapture = undefined;
  const capture = session.nativeCapture;
  if (!capture) return;
  session.nativeCapture = undefined;
  capture.worker.stop();
  if (win && !win.isDestroyed() && win.webContents.mainFrame === capture.target.frame) {
    win.webContents.send('remote:native-capture-failed', capture.target.token);
    if (failed) announce('native-capture-failed', { id: session.id, token: capture.target.token });
  }
}

function nativeAvcQuality(quality) {
  return !!quality && !quality.hdr && !quality.chroma444 &&
    [0, 720, 1080, 1440, 2160].includes(quality.height) && [0, 30, 60, 90, 120, 144].includes(quality.fps);
}

function hdrSource(monitor, quality, maxHeight) {
  const [left, top, width, height] = physicalDisplayBounds(monitor);
  return { x: left + Math.floor(width / 2), y: top + Math.floor(height / 2),
    ...(!quality.hdr ? { avc: true } : {}),
    ...(!quality.bitrateKbps && !quality.preset ? { adaptive: true } : {}),
    ...(!quality.height ? { autoSize: true } : {}),
    ...hdrStreamSettings(quality, width, height, maxHeight) };
}

function switchSessionHdrMedia(session, target, display, quality = session.hdrMedia?.quality, maxHeight = session.hdrMedia?.maxHeight) {
  const media = session.hdrMedia;
  if (!media) return false;
  if (!media.preparing && media.display === session.screen && session.established && !session.secureDesktop &&
      !session.restartPending && !clientLocked() && media.relay === (session.usingRelay === true) &&
      media.worker?.switchSource(hdrSource(target, quality, maxHeight))) {
    media.display = display;
    media.quality = quality;
    media.maxHeight = maxHeight;
    return true;
  }
  stopSessionHdrMedia(session, true);
  return false;
}

function hdrMediaBinary() {
  return app.isPackaged ? path.join(process.resourcesPath, 'uu-hdr-media.exe') :
    path.join(__dirname, '..', 'build', 'native-capture', 'Release', 'uu-hdr-media.exe');
}

function openSessionHdrMedia(session, request, quality, maxHeight, relay, preparing = false, lan = false) {
  const { id } = session;
  const monitor = findDisplay(session.screen);
  if (!monitor) return false;
  const servers = relay ? session.relayServer && [session.relayServer] :
    stunServers(profile.origin).map((url) => ({ urls: [url] }));
  if (!servers) return false;
  const binary = hdrMediaBinary();
  if (!fs.existsSync(binary)) return false;
  const media = { request, display: session.screen, quality, maxHeight, relay, preparing };
  session.hdrMedia = media;
  try {
    const configuration = { servers, relay, lan, ...hdrSource(monitor, quality, maxHeight) };
    const [, , width, height] = physicalDisplayBounds(monitor);
    const dimensions = hdrFrameSize(width, height, configuration.height);
    const options = {
      binary, configuration,
      offer: (sdp) => {
        if (session.hdrMedia !== media) return;
        if (!canShareScreen(session) || media.display !== session.screen ||
            session.secureDesktop || session.restartPending) {
          stopSessionHdrMedia(session);
          return;
        }
        const offer = { id, request, sdp, ...dimensions };
        if (media.preparing) media.pendingOffer = offer;
        else announce('hdr-media-offer', offer);
      },
      connected: () => {
        if (session.hdrMedia !== media || !canShareScreen(session) || !session.established || session.secureDesktop ||
            session.restartPending || clientLocked() || privacyScreen || media.display !== session.screen) return;
        const displays = screen.getAllDisplays();
        const alternate = displays.length === 2 && displays.find(item => String(item.id) !== session.screen);
        if (alternate) media.worker?.prepareSource?.(hdrSource(alternate, media.quality, media.maxHeight));
      },
      suspended: () => {
        if (session.hdrMedia === media && media.display === session.screen) {
          announce('hdr-media-sdr', { id, request, display: media.display });
        }
      },
      ended: () => {
        if (session.hdrMedia !== media) return;
        stopSessionHdrMedia(session);
        if (!media.preparing) announce('hdr-media-ended', { id, request });
      }
    };
    media.worker = session.preparedHdr?.take(options) ?? startHdrMedia(options);
    session.preparedHdr = undefined;
    return true;
  } catch {
    stopSessionHdrMedia(session);
    return false;
  }
}

function stopSessionHdrMedia(session, report = false) {
  session?.preparedHdr?.stop();
  if (session) session.preparedHdr = undefined;
  const media = session?.hdrMedia;
  if (!media) return;
  session.hdrMedia = undefined;
  media.worker?.stop();
  if (report) announce('hdr-media-ended', { id: session.id, request: media.request });
}

function canMuteHostOutput(session) {
  return canShareScreen(session) && !session.fileOnly && session.established && session.audioRequested &&
    session.audioCaptureGranted === true && profile.hostOutputMuteAllowed === true &&
    session.hostOutputMuteBlocked !== true && !session.restartPending && !stopping;
}

function canRemoteMuteHostOutput(session) {
  return canMuteHostOutput(session) && !clientLocked() && !localInputSuspended() && !session.viewOnlyOverride &&
    session.permission.includes('input') && profile.trustedControllers[session.peer]?.permissions?.includes('input') &&
    !session.outputMuteRemoteSuppressed;
}

function readHostOutputMute(session) {
  const owner = hostOutputMute?.session === session ? hostOutputMute : null;
  return { available: canRemoteMuteHostOutput(session) && (!owner || owner.remote), muted: owner?.muted === true };
}

function publishHostOutputMute(session, reason) {
  updateTrayMenu();
  if (session !== active) return;
  announce('host-output-mute', { id: session.id, ...readHostOutputMute(session), reason });
}

function releaseHostOutputMute(session = active) {
  const owner = hostOutputMute;
  if (!owner || owner.session !== session) return;
  owner.releasing = true;
  owner.guardian.stop();
  return owner.guardian.closed;
}

function setHostOutputMuteAllowed(enabled) {
  if (typeof enabled !== 'boolean') throw Error('静音授权选项无效。');
  if (enabled && active) throw Error('请在远程会话结束后开启此授权。');
  const next = { ...profile, hostOutputMuteAllowed: enabled };
  persistProfile(next);
  profile = next;
  if (!enabled && hostOutputMute) releaseHostOutputMute(hostOutputMute.session);
  if (active?.role === 'host') publishHostOutputMute(active);
  return enabled;
}

async function setHostOutputMute({ id, muted, remote, audioWasPresent } = {}) {
  const session = active;
  if (!session || session.id !== id || session.role !== 'host' || typeof muted !== 'boolean' || typeof remote !== 'boolean' ||
      typeof audioWasPresent !== 'boolean') return null;
  const eligible = () => remote ? canRemoteMuteHostOutput(session) : canMuteHostOutput(session);
  if ((muted || remote) && !eligible())
    return { ok: false, ...readHostOutputMute(session) };
  if (remote && !muted && hostOutputMute?.session === session && !hostOutputMute.remote)
    return { ok: false, ...readHostOutputMute(session) };
  if (muted && performance.now() - (session.hostOutputMuteRenewed ?? -Infinity) > 3500)
    return { ok: false, ...readHostOutputMute(session) };
  if (!muted) {
    if (!remote) session.outputMuteRemoteSuppressed = true;
    const result = await releaseHostOutputMute(session);
    return { ok: result !== 'restore-failed', ...readHostOutputMute(session) };
  }
  if (hostOutputMute) return {
    ok: hostOutputMute.session === session && hostOutputMute.muted === true && !hostOutputMute.releasing,
    ...readHostOutputMute(session)
  };

  const guardian = openOutputMuteGuardian(inputHelperPath());
  if (!guardian) return { ok: false, ...readHostOutputMute(session) };
  const owner = { session, guardian, remote, muted: false };
  hostOutputMute = owner;
  owner.timer = setInterval(() => {
    if (hostOutputMute !== owner || owner.releasing || !eligible() || performance.now() - session.hostOutputMuteRenewed > 3500) {
      guardian.stop();
    } else if (owner.muted) guardian.keep();
  }, 1000);
  void guardian.closed.then((result) => {
    clearInterval(owner.timer);
    if (hostOutputMute === owner) hostOutputMute = undefined;
    const reason = result === 'restored' && owner.audioLost ? 'audio-lost' : result;
    if (['device-change', 'restore-failed', 'audio-lost'].includes(reason)) session.hostOutputMuteBlocked = true;
    if (reason === 'local-change' || reason === 'restore-failed') session.outputMuteRemoteSuppressed = true;
    publishHostOutputMute(session, reason);
    if (reason === 'restore-failed') announce('notice', { message: '无法恢复被控电脑的声音，请检查 Windows 声音设置。' });
  });
  if (!await guardian.ready || !eligible() || owner.releasing || hostOutputMute !== owner) {
    guardian.stop();
    return { ok: false, ...readHostOutputMute(session) };
  }
  owner.muted = true;
  if (audioWasPresent) {
    const now = performance.now();
    owner.probeStarts = now + 1200;
    owner.probeDeadline = now + 3800;
  }
  publishHostOutputMute(session);
  return { ok: true, ...readHostOutputMute(session) };
}

function renewHostOutputMute({ id, live, audioPresent } = {}) {
  const session = active;
  if (!session || session.id !== id || session.role !== 'host' || typeof live !== 'boolean' ||
      typeof audioPresent !== 'boolean') return null;
  session.hostOutputMuteRenewed = live ? performance.now() : -Infinity;
  const owner = hostOutputMute;
  if (owner?.session === session) {
    if (!live || !(owner.remote ? canRemoteMuteHostOutput(session) : canMuteHostOutput(session))) releaseHostOutputMute(session);
    else if (owner.probeDeadline) {
      const now = performance.now();
      if (audioPresent && now >= owner.probeStarts) owner.probeDeadline = undefined;
      else if (now > owner.probeDeadline) {
        owner.audioLost = true;
        releaseHostOutputMute(session);
      }
    }
  }
  return readHostOutputMute(session);
}

function canUseHostGamepad(session = active) {
  return canShareScreen(session) && !session.fileOnly && session.established && !session.restartPending &&
    !session.viewOnlyOverride && session.permission.includes('input') && profile.virtualGamepadAllowed === true &&
    !clientLocked() && !localInputSuspended() && !stopping;
}

function stopHostGamepad(session) {
  const owner = hostGamepad;
  if (!owner || (session && owner.session !== session)) return;
  hostGamepad = undefined;
  clearTimeout(owner.lease);
  clearTimeout(owner.stateExpiry);
  owner.guardian.release();
  owner.guardian.stop();
}

async function syncHostGamepadSession({ id, live } = {}) {
  const session = active;
  if (!session || session.id !== id || session.role !== 'host' || typeof live !== 'boolean') return false;
  if (!live || !canUseHostGamepad(session)) {
    stopHostGamepad(session);
    return false;
  }
  if (hostGamepad && hostGamepad.session !== session) stopHostGamepad();
  if (!hostGamepad) {
    const guardian = openGamepadGuardian(inputHelperPath());
    const owner = { session, guardian, ready: false };
    hostGamepad = owner;
    owner.lease = setTimeout(() => stopHostGamepad(session), 3800);
    void guardian.closed.then(() => {
      if (hostGamepad === owner) {
        clearTimeout(owner.lease);
        clearTimeout(owner.stateExpiry);
        hostGamepad = undefined;
      }
    });
    const ok = await guardian.ready;
    if (!ok || hostGamepad !== owner || !canUseHostGamepad(session)) {
      stopHostGamepad(session);
      return false;
    }
    owner.ready = true;
  }
  clearTimeout(hostGamepad.lease);
  hostGamepad.lease = setTimeout(() => stopHostGamepad(session), 3800);
  hostGamepad.guardian.keep();
  return true;
}

function applyHostGamepadFrame({ id, frame } = {}) {
  const session = active;
  const owner = hostGamepad;
  if (!owner?.ready || owner.session !== session || session?.id !== id || !canUseHostGamepad(session)) return false;
  const bytes = frame instanceof Uint8Array ? frame : ArrayBuffer.isView(frame) ? new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength) : null;
  const parsed = parseGamepadFrame(bytes);
  if (!parsed || parsed.slot !== 0 || parsed.flags !== 1 || !isNewGamepadSequence(parsed.seq, session.gamepadSequence ?? null)) return false;
  session.gamepadSequence = parsed.seq;
  clearTimeout(owner.stateExpiry);
  clearTimeout(owner.lease);
  owner.lease = setTimeout(() => stopHostGamepad(session), 3800);
  if (!owner.guardian.submit(parsed)) {
    stopHostGamepad(session);
    return false;
  }
  owner.stateExpiry = setTimeout(() => {
    if (hostGamepad === owner && !owner.guardian.release()) stopHostGamepad(session);
  }, 450);
  return true;
}

function canShowHostInk(session, generation, display) {
  return !clientLockPrompt && canShareScreen(session) && session.screen === display && session.directRestart === true &&
    !session.restartPending && generation === (session.appRouteGeneration || 0) && !privacyScreen &&
    (session.viewOnlyOverride === true || samePermissions(session.permission, ['view']));
}

function closeHostInk(session, notify = false) {
  const ink = session?.hostInk;
  if (!ink) return;
  session.hostInk = undefined;
  ink.overlay.close();
  if (notify) announce('view-ink-closed', { id: session.id, request: ink.request });
}

async function openHostInk({ id, request, display, generation } = {}) {
  const session = active;
  if (!session || session.id !== id || typeof request !== 'string' || !inkId.test(request) ||
      typeof display !== 'string' || !inkDisplay.test(display) || !Number.isSafeInteger(generation) ||
      !canShowHostInk(session, generation, display) || session.hostInk) return null;
  const now = performance.now();
  if (now - (session.lastInkOpenedAt ?? -Infinity) < 750) return null;
  const monitor = findDisplay(display);
  if (!monitor) return null;
  session.lastInkOpenedAt = now;
  const ink = { session: id, request, display, generation, epoch: randomBytes(16).toString('hex'),
    seq: 0, allowance: 4, updatedAt: now, ready: false };
  ink.overlay = createInkOverlay({ BrowserWindow, helper: inputHelperPath(), qaDir: process.env.UU_QA_DIR,
    owner: ink, bounds: monitor.bounds, failed: () => { if (session.hostInk === ink) closeHostInk(session, true); } });
  session.hostInk = ink;
  if (!await ink.overlay.open() || session.hostInk !== ink || !canShowHostInk(session, generation, display)) {
    if (session.hostInk === ink) closeHostInk(session);
    return null;
  }
  ink.ready = true;
  return { epoch: ink.epoch, display };
}

function applyHostInk({ id, display, epoch, seq, points } = {}) {
  const session = active;
  const ink = session?.hostInk;
  if (!ink?.ready || session.id !== id || ink.epoch !== epoch || ink.display !== display ||
      !canShowHostInk(session, ink.generation, display) || !Number.isSafeInteger(seq) || seq <= ink.seq ||
      seq > 0xffffffff || !validInkPoints(points)) return false;
  ink.seq = seq;
  const now = performance.now();
  ink.allowance = Math.min(4, ink.allowance + (now - ink.updatedAt) * .008);
  ink.updatedAt = now;
  if (ink.allowance < 1 && points.length) return false;
  if (ink.allowance < 1 && !ink.visible) return true;
  ink.allowance = Math.max(0, ink.allowance - 1);
  if (!ink.overlay.draw(points)) {
    closeHostInk(session, true);
    return false;
  }
  ink.visible = points.length > 0;
  return true;
}

function ensureVirtualDisplayGuardian() {
  if (virtualDisplayGuardian) return virtualDisplayGuardian;
  const guardian = openVirtualDisplayGuardian(inputHelperPath());
  virtualDisplayGuardian = guardian;
  guardian.closed.then(() => {
    if (virtualDisplayGuardian === guardian) {
      virtualDisplayGuardian = undefined;
      superScreenSlot = null;
      wirelessDisplaySlot = null;
      headlessVirtualSlot = null;
      virtualDisplayState = { driverInstalled: false, maxSlots: 4, superTakeover: false, monitors: [] };
    }
  });
  return guardian;
}

async function queryVirtualDisplayState() {
  if (virtualDisplayGuardian) {
    const reply = await virtualDisplayGuardian.query();
    if (reply?.state) {
      virtualDisplayState = reply.state;
      return virtualDisplayState;
    }
  }
  virtualDisplayState = await probeVirtualDisplayDriver(inputHelperPath());
  return virtualDisplayState;
}

function nextFreeVirtualSlot(state) {
  const used = new Set((state?.monitors || []).map((m) => m.slot));
  for (let s = 0; s < (state?.maxSlots || 4); s++) {
    if (!used.has(s)) return s;
  }
  return -1;
}

async function waitForAddedDisplay(beforeIds, timeoutMs = 3500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const added = screen.getAllDisplays().filter((d) => !beforeIds.has(String(d.id)));
    if (added.length === 1) return String(added[0].id);
    if (added.length > 1) return undefined;
    await new Promise((r) => setTimeout(r, 150));
  }
  return undefined;
}

async function createHostVirtualDisplay({ slot, width, height, hz, extend = true } = {}, owner) {
  const allowed = () => !privacyScreen && (!owner || active === owner && canUseRemoteVirtualDisplay(owner));
  const current = await queryVirtualDisplayState();
  if (!allowed()) throw Error('远端虚拟屏授权已结束。');
  if (!current.driverInstalled) throw Error('额外的虚拟屏功能需要 Own Remote 虚拟显示驱动。');
  if (!canAddVirtualMonitor({ totalDisplays: screen.getAllDisplays().length, activeVirtualCount: current.monitors.length })) {
    throw Error('已达到虚拟显示器上限（最多创建 3 块虚拟屏，且总显示器数不超过 5 块）。');
  }
  const chosenSlot = slot === undefined ? nextFreeVirtualSlot(current) : Number(slot);
  const spec = validVirtualMonitorSpec({ slot: chosenSlot, width, height, hz });
  if (!spec) throw Error('虚拟显示器参数无效或已达到上限。');
  if (current.monitors.some((monitor) => monitor.slot === spec.slot)) throw Error('虚拟显示器槽位已在使用。');
  const before = new Set(screen.getAllDisplays().map((d) => String(d.id)));
  const guardian = ensureVirtualDisplayGuardian();
  const reply = await guardian.create(spec.slot, spec.width, spec.height, spec.hz, extend);
  if (!reply?.ok) throw Error('无法创建虚拟显示器。');
  virtualDisplayState = reply.state;
  if (owner) {
    owner.virtualSlots ??= new Set();
    owner.virtualSlots.add(spec.slot);
  }
  const displayId = await waitForAddedDisplay(before);
  if (!allowed() || (!displayId && !process.env.UU_QA_DIR)) {
    if (!owner || owner.virtualSlots.delete(spec.slot)) await removeHostVirtualDisplay(spec.slot);
    throw Error('无法确认新增显示器。');
  }
  announce('display-change');
  return { ...virtualDisplayState, createdSlot: spec.slot, displayId };
}

async function removeHostVirtualDisplay(slot) {
  if (!Number.isInteger(slot) || slot < 0 || slot >= 4) throw Error('虚拟屏槽位无效。');
  if (!virtualDisplayGuardian) return queryVirtualDisplayState();
  const reply = await virtualDisplayGuardian.remove(slot);
  if (!reply?.ok) throw Error('无法移除虚拟显示器。');
  if (reply?.state) virtualDisplayState = reply.state;
  if (superScreenSlot === slot) superScreenSlot = null;
  if (wirelessDisplaySlot === slot) wirelessDisplaySlot = null;
  if (headlessVirtualSlot === slot) headlessVirtualSlot = null;
  announce('display-change');
  return virtualDisplayState;
}

function canUseRemoteVirtualDisplay(session) {
  return canShareScreen(session) && session.established && !session.restartPending && !session.viewOnlyOverride &&
    session.permission.includes('input') && profile.virtualDisplayAllowed === true &&
    profile.trustedControllers[session.peer]?.permissions?.includes('input') && !clientLocked();
}

async function releaseHostVirtualDisplays(session) {
  const slots = [...(session.virtualSlots || [])];
  session.virtualSlots?.clear();
  for (const slot of slots) {
    try { await removeHostVirtualDisplay(slot); } catch { /* The helper releases its leases when it exits. */ }
  }
}

async function enterSuperScreen(session, { width = 2560, height = 1440, hz = 120, takeover = false } = {}) {
  if (!canUseRemoteVirtualDisplay(session) || superScreenSlot !== null) return { ok: false };
  const current = await queryVirtualDisplayState();
  if (!canUseRemoteVirtualDisplay(session) || superScreenSlot !== null) return { ok: false };
  if (!current.driverInstalled) return { ok: false, error: 'driver-missing' };
  const chosenSlot = superScreenSlot ?? nextFreeVirtualSlot(current);
  const spec = validVirtualMonitorSpec({ slot: chosenSlot, width, height, hz });
  if (!spec) return { ok: false };
  const before = new Set(screen.getAllDisplays().map((d) => String(d.id)));
  const guardian = ensureVirtualDisplayGuardian();
  session.virtualTopologyChanging = true;
  try {
    const reply = await guardian.superEnter(spec.slot, spec.width, spec.height, spec.hz, takeover === true);
    if (!reply?.ok) return { ok: false };
    virtualDisplayState = reply.state;
    const displayId = await waitForAddedDisplay(before);
    if (!canUseRemoteVirtualDisplay(session) || (!displayId && !process.env.UU_QA_DIR)) {
      await guardian.superExit(spec.slot);
      return { ok: false };
    }
    superScreenSlot = spec.slot;
    announce('display-change');
    return { ok: true, slot: spec.slot, displayId, state: virtualDisplayState };
  } finally {
    session.virtualTopologyChanging = false;
  }
}

async function exitSuperScreen() {
  if (superScreenSlot === null || !virtualDisplayGuardian) return { ok: true, state: virtualDisplayState };
  const slot = superScreenSlot;
  superScreenSlot = null;
  const reply = await virtualDisplayGuardian.superExit(slot);
  if (reply?.state) virtualDisplayState = reply.state;
  announce('display-change');
  return { ok: Boolean(reply?.ok), state: virtualDisplayState };
}

async function enterWirelessDisplay(session, { width = 1920, height = 1080, hz = 60 } = {}) {
  if (!canUseRemoteVirtualDisplay(session) || wirelessDisplaySlot !== null) return { ok: false };
  const current = await queryVirtualDisplayState();
  if (!canUseRemoteVirtualDisplay(session) || wirelessDisplaySlot !== null) return { ok: false };
  if (!current.driverInstalled) return { ok: false, error: 'driver-missing' };
  const chosenSlot = wirelessDisplaySlot ?? nextFreeVirtualSlot(current);
  const spec = validVirtualMonitorSpec({ slot: chosenSlot, width, height, hz });
  if (!spec) return { ok: false };
  const before = new Set(screen.getAllDisplays().map((d) => String(d.id)));
  const guardian = ensureVirtualDisplayGuardian();
  const reply = await guardian.create(spec.slot, spec.width, spec.height, spec.hz, true);
  if (!reply?.ok) return { ok: false };
  virtualDisplayState = reply.state;
  wirelessDisplaySlot = spec.slot;
  const displayId = await waitForAddedDisplay(before);
  if (!canUseRemoteVirtualDisplay(session) || (!displayId && !process.env.UU_QA_DIR)) {
    await exitWirelessDisplay();
    return { ok: false };
  }
  announce('display-change');
  return { ok: true, slot: spec.slot, displayId, state: virtualDisplayState };
}

async function exitWirelessDisplay() {
  if (wirelessDisplaySlot === null) return { ok: true, state: virtualDisplayState };
  const slot = wirelessDisplaySlot;
  wirelessDisplaySlot = null;
  await removeHostVirtualDisplay(slot).catch(() => {});
  return { ok: true, state: virtualDisplayState };
}

async function ensureHeadlessVirtualDisplay() {
  if (screen.getAllDisplays().length > 0 || profile?.headlessVirtualDisplay !== true) return selectedDisplay;
  try {
    const res = await createHostVirtualDisplay({ slot: 0, width: 1920, height: 1080, hz: 60, extend: false });
    headlessVirtualSlot = res.createdSlot;
    return res.displayId;
  } catch {
    return undefined;
  }
}

function findDisplay(id) {
  return screen.getAllDisplays().find((display) => String(display.id) === id);
}

function privacyState(enabled, error) {
  return { enabled, ...(error ? { failed: true, error } : {}) };
}

function privacySettings(value) {
  return { autoMute: value?.autoMute === true, autoStart: value?.autoStart === true };
}

function privacyWallpaperPath() {
  return path.join(app.getPath('userData'), 'privacy-wallpaper.png');
}

function readWallpaperImage(filename) {
  const file = fs.openSync(filename, 'r');
  try {
    const stats = fs.fstatSync(file);
    if (!stats.isFile() || stats.size < 8 || stats.size > 24 * 1024 ** 2) return null;
    const bytes = Buffer.alloc(stats.size);
    let offset = 0;
    while (offset < bytes.length) {
      const received = fs.readSync(file, bytes, offset, bytes.length - offset, null);
      if (!received) return null;
      offset += received;
    }
    if (!bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
        !bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return null;
    const image = nativeImage.createFromBuffer(bytes);
    if (image.isEmpty()) return null;
    const { width, height } = image.getSize();
    if (width < 1 || height < 1 || width > 8192 || height > 8192 || width * height > 24_000_000) return null;
    if (Math.max(width, height) <= 4096) return image;
    return image.resize(width >= height ? { width: 4096 } : { height: 4096 });
  } finally {
    fs.closeSync(file);
  }
}

async function choosePrivacyWallpaper() {
  if (active) throw Error('请先结束当前远程连接，再选择壁纸。');
  const revision = clientLockRevision;
  return showLocalFilePicker(async (signal) => {
    const selected = await dialog.showOpenDialog(win, {
      title: '选择防窥屏壁纸', properties: ['openFile', 'dontAddToRecent'],
      filters: [{ name: 'PNG 或 JPEG 图片', extensions: ['png', 'jpg', 'jpeg'] }]
    });
    if (selected.canceled || selected.filePaths.length !== 1 || signal.aborted) return null;
    requireUnlockedSettings(revision);
    let image;
    try { image = readWallpaperImage(selected.filePaths[0]); }
    catch { throw Error('无法读取所选壁纸。'); }
    if (!image || image.isEmpty()) throw Error('请选择 24 MB 以内、最多 2400 万像素的有效 PNG 或 JPEG 图片。');

    const file = privacyWallpaperPath();
    const staged = file + '.new';
    try {
      const png = image.toPNG();
      if (!png.length) throw Error('无法转换所选图片。');
      fs.writeFileSync(staged, png);
      fs.renameSync(staged, file);
    } catch {
      fs.rmSync(staged, { force: true });
      throw Error('无法保存防窥屏壁纸。');
    }
    return true;
  });
}

function registerPrivacyShortcut(owner) {
  if (process.env.UU_QA_DIR) return true;
  owner.shortcut = globalShortcut.register('CommandOrControl+Alt+Shift+P', () => {
    if (privacyScreen === owner) closeSession('已从本机结束防窥连接。', true);
  });
  return owner.shortcut;
}

function openPrivacyCurtain() {
  const wallpaper = privacyWallpaperPath();
  const args = fs.existsSync(wallpaper) ? ['--privacy-curtain', wallpaper] : ['--privacy-curtain'];
  const child = spawn(inputHelperPath(), args, {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
  });
  let stopped = false;
  let killTimer;
  let complete;
  const closed = new Promise((resolve) => child.once('close', resolve));
  const ready = new Promise((resolve) => { complete = resolve; });
  const timer = setTimeout(() => complete(false), 1500);
  let response = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    response += chunk;
    if (response.includes('\n') || response.length > 16) complete(response.trim() === 'ready');
  });
  child.stdin.on('error', () => complete(false));
  child.on('error', () => complete(false));
  void closed.then(() => { clearTimeout(killTimer); complete(false); });
  void ready.then(() => clearTimeout(timer));
  return { ready, closed, stop() {
    if (stopped || child.exitCode !== null || child.signalCode !== null) return;
    stopped = true;
    child.stdin.end();
    killTimer = setTimeout(() => child.kill(), 750);
  } };
}

function applyPrivacyAutoMute(owner) {
  const session = owner.session;
  if (canMuteHostOutput(session) && profile.privacySettings?.autoMute === true && !hostOutputMute) {
    session.hostOutputMuteRenewed = performance.now();
    void setHostOutputMute({ id: session.id, muted: true, remote: false, audioWasPresent: false }).catch(() => {});
    owner.outputMute = hostOutputMute;
  }
}

async function enableStandardPrivacy(session) {
  if (privacyScreen || !canShareScreen(session) || session.secureDesktop || clientLocked() || clientLockPrompt) {
    return privacyState(Boolean(privacyScreen?.enabled), 'busy');
  }
  const owner = { session, enabled: false };
  privacyScreen = owner;
  try {
    if (!registerPrivacyShortcut(owner)) {
      disablePrivacyScreen();
      return privacyState(false, 'shortcut');
    }
    if (privacyCurtainClosing) await privacyCurtainClosing;
    if (privacyScreen !== owner || !canShareScreen(session)) return null;
    session.nativeCapture?.worker?.useWindowCapture?.();
    const curtain = openPrivacyCurtain();
    owner.curtain = curtain;
    void curtain.closed.then(() => {
      if (privacyScreen === owner && owner.enabled) {
        closeSession('防窥遮挡已结束，远程会话已断开。', true);
      }
    });
    if (await curtain.ready && privacyScreen === owner && canShareScreen(session)) {
      owner.enabled = true;
      applyPrivacyAutoMute(owner);
      return privacyState(true);
    }
  } catch { /* Clean up a partially opened curtain before reporting the failure. */ }
  if (privacyScreen !== owner) return null;
  await disablePrivacyScreen();
  return privacyState(false, 'curtain');
}

async function applyDefaultPrivacy(session) {
  const trusted = profile.trustedControllers[session.peer]?.permissions;
  if (profile.privacySettings?.autoStart !== true || !canShareScreen(session) || session.secureDesktop ||
      !trusted || !session.permission.every((permission) => trusted.includes(permission))) return true;
  if ((await enableStandardPrivacy(session))?.enabled) return true;
  if (active === session) closeSession('默认防窥未能开启，远程会话已断开。', true);
  return false;
}

async function beginPrivacyChange(session, enabled, remotely) {
  const current = privacyScreen;
  if (current && !current.enabled) return privacyState(false, 'busy');
  if (Boolean(current?.enabled) === enabled) return privacyState(enabled);
  if (!enabled) {
    await disablePrivacyScreen();
    return privacyState(false);
  }
  if (remotely && !profile.trustedControllers[session.peer]?.permissions?.includes('input'))
    return privacyState(false, 'permission');
  if (!session.established || session.restartPending || session.virtualTopologyChanging ||
      superScreenSlot !== null || wirelessDisplaySlot !== null) return privacyState(false, 'busy');
  return enableStandardPrivacy(session);
}

function updateTrayMenu() {
  if (!tray) return;
  const elevatedMouse = inputHelper?.adminMouse === true || defaultAdminMouse(active);
  const mouseStatus = startupAdminMouse?.stdin.writable || inputHelper?.adminMouse
    ? '管理员鼠标已授权' : '管理员鼠标未授权';
  tray.setToolTip('Own Remote · ' + (allowHosting ? '已开启被控' : '未开启被控') + ' · ' + mouseStatus);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示主窗口', click: () => { if (win && !win.isDestroyed()) { win.show(); win.focus(); } } },
    { label: allowHosting ? '被控状态：已开启' : '被控状态：已关闭', enabled: false },
    { label: mouseStatus, enabled: false },
    { label: '启动时授权管理员鼠标', type: 'checkbox', checked: profile?.adminMouseAtStartup === true,
      enabled: !clientLocked() && !windowsSessionLocked && !startupAdminMouseConsent,
      click: (item) => void setStartupAdminMouse(item.checked) },
    { label: elevatedMouse ? '撤销管理员窗口鼠标授权' : '允许远程鼠标点击管理员窗口',
      visible: elevatedMouse || adminMouseSession(active), click: () => {
        if (!adminMouseSession(active)) return;
        if (elevatedMouse || startupAdminMouse) {
          active.startupAdminMouseRevoked = elevatedMouse;
          stopInput();
          updateTrayMenu();
        } else void authorizeAdminMouse();
      } },
    { type: 'separator' },
    { label: '恢复本机声音', visible: hostOutputMute?.muted === true, click: () => {
      if (!hostOutputMute || hostOutputMute.session !== active) return;
      active.outputMuteRemoteSuppressed = true;
      releaseHostOutputMute();
    } },
    { label: '退出远程桌面', enabled: !clientLocked(), click: () => app.quit() }
  ]));
}

function ensureTray() {
  if (tray || process.env.UU_QA_DIR) return;
  try {
    tray = new Tray(nativeImage.createFromPath(APP_ICON));
    tray.on('click', () => { if (win && !win.isDestroyed()) { win.show(); win.focus(); } });
    tray.on('double-click', () => { if (win && !win.isDestroyed()) { win.show(); win.focus(); } });
    updateTrayMenu();
  } catch {
    tray = undefined;
  }
}

function announce(type, data = {}) {
  if (win && !win.isDestroyed()) win.webContents.send('remote:event', { type, ...data });
}

function localTcpMappings() { return readTcpMappings(profile?.tcpMappings); }

function saveTcpMappings(entries) {
  const next = { ...profile, tcpMappings: entries };
  persistProfile(next);
  profile = next;
  if (active?.role === 'host') closeTcpMapping(active, true);
  return entries;
}

async function approveTcpMapping(request) {
  if (active) throw Error('请先结束远程会话，再批准要共享的本机端口。');
  const revision = clientLockRevision;
  const entry = createTcpMapping(request, localTcpMappings());
  if (!entry) throw Error('请填写有效名称、本机或内网 IPv4（127.0.0.1 / 10.x / 172.16-31.x / 192.168.x）和可用端口，最多共享 8 个。');
  const isLan = entry.host !== '127.0.0.1';
  const confirmation = await showProtectedDialog(() => dialog.showMessageBox(win, {
    type: 'warning', buttons: ['取消', '授权端口'], defaultId: 0, cancelId: 0,
    message: `允许长期获准操控的设备访问 ${entry.host}:${entry.port}？`,
    detail: isLan
      ? '该地址为本机所在局域网内网服务。远控时，对端的本机程序将通过本机转发访问该内网端口，请确认目标服务允许这样访问。'
      : '远控时，对端的本机程序可以直接与此本机服务通信。请确认该服务允许这样访问。'
  }));
  if (confirmation?.response !== 1 || active) return localTcpMappings();
  requireUnlockedSettings(revision);
  const entries = localTcpMappings();
  if (entries.length >= 8 || entries.some(({ host, port }) => (host || '127.0.0.1') === entry.host && port === entry.port)) return entries;
  return saveTcpMappings([...entries, entry]);
}

function tcpMappingAllowed(session) {
  const hasScope = session?.tcpOnly ? session.permission.includes('tcp') : session?.permission.includes('input');
  if (!session || session !== active || !ready || stopping || clientLocked() || clientLockPrompt || session.fileOnly ||
      session.viewOnlyOverride || session.restartPending || !session.established || !hasScope) return false;
  if (session.role === 'host') {
    const hostOk = session.tcpOnly ? (allowHosting && !hostingPaused && session.authorized) : canShareScreen(session);
    return hostOk && !localInputSuspended() &&
      profile.trustedControllers[session.peer]?.permissions?.includes('input') === true;
  }
  return session.authenticated && rememberedPermissions(session.peer, ['input']);
}

function closeTcpMapping(session, notifyPeer = false) {
  const owner = session?.tcpMapping;
  if (!owner) return;
  session.tcpMapping = undefined;
  clearTimeout(owner.timeout);
  clearTimeout(owner.lease);
  owner.transport.close();
  if (notifyPeer && session === active) announce('tcp-map-close', { id: session.id, token: owner.token });
}

function tcpMappingSession({ id, token, live, sequence } = {}) {
  const session = active;
  if (session?.id !== id || !tcpMappingId(token) || typeof live !== 'boolean' || !Number.isSafeInteger(sequence) ||
      sequence <= (session.tcpMapSequence || 0)) return false;
  session.tcpMapSequence = sequence;
  if (!live || !tcpMappingAllowed(session)) {
    if (session.tcpMapping?.token === token) closeTcpMapping(session);
    return false;
  }
  if (session.tcpMapping && session.tcpMapping.token !== token) closeTcpMapping(session, true);
  if (!session.tcpMapping) {
    const owner = { token, queued: 0 };
    const current = () => session.tcpMapping === owner && tcpMappingAllowed(session);
    owner.transport = createTcpMapSession({
      role: session.role, allowed: current, mappings: localTcpMappings,
      send: (packet) => {
        if (!current()) return;
        if (owner.queued >= 64) return closeTcpMapping(session, true);
        owner.queued++;
        if (!owner.timeout) owner.timeout = setTimeout(() => closeTcpMapping(session, true), 5000);
        announce('tcp-map-send', { id, token, packet });
      },
      changed: () => {
        if (current()) announce('tcp-map-state', { id, token, state: owner.transport.state() });
      },
      failed: () => closeTcpMapping(session, true)
    });
    session.tcpMapping = owner;
  }
  const owner = session.tcpMapping;
  clearTimeout(owner.lease);
  owner.lease = setTimeout(() => closeTcpMapping(session, true), 3800);
  owner.transport.refresh();
  return true;
}

function withTcpMapping({ id, token } = {}) {
  const session = active;
  const owner = session?.tcpMapping;
  return session?.id === id && owner?.token === token && tcpMappingAllowed(session) ? owner : null;
}

function diskMountAllowed(session) {
  if (!session || session !== active || !ready || stopping || clientLocked() || clientLockPrompt || session.fileOnly ||
      session.viewOnlyOverride || session.restartPending || !session.established ||
      !session.permission.includes('input') || !session.permission.includes('files')) return false;
  return session.role === 'host'
    ? canShareScreen(session) && profile.diskMountAllowed === true && !localInputSuspended() &&
      profile.trustedControllers[session.peer]?.permissions?.includes('files') === true
    : session.authenticated && rememberedPermissions(session.peer, ['input', 'files']);
}

function closeDiskMount(session, notifyPeer = false) {
  const owner = session?.diskMount;
  if (!owner) return;
  session.diskMount = undefined;
  clearTimeout(owner.lease);
  owner.transport.close();
  if (notifyPeer && session === active) announce('disk-mount-close', { id: session.id, token: owner.token });
}

function diskMountSession({ id, token, live, sequence } = {}) {
  const session = active;
  if (session?.id !== id || !tcpMappingId(token) || typeof live !== 'boolean' || !Number.isSafeInteger(sequence) ||
      sequence <= (session.diskMountSequence || 0)) return false;
  session.diskMountSequence = sequence;
  if (!live || !diskMountAllowed(session)) {
    if (session.diskMount?.token === token) closeDiskMount(session);
    return false;
  }
  if (session.diskMount && session.diskMount.token !== token) closeDiskMount(session, true);
  if (!session.diskMount) {
    const owner = { token };
    const currentAllowed = () => session.diskMount === owner && diskMountAllowed(session);
    owner.transport = createDiskMountSession({
      role: session.role,
      allowed: currentAllowed,
      helperPath: inputHelperPath(),
      onApproveMount: async ({ label, readOnly, driveLetter }) => {
        if (!currentAllowed()) return false;
        const signal = AbortSignal.timeout(45_000);
        const res = await showProtectedDialog(() => dialog.showMessageBox(win, {
          type: readOnly ? 'question' : 'warning',
          title: '确认远程磁盘挂载',
          message: `允许远端设备将其本地目录「${label}」挂载为本机 ${driveLetter}:\\ 盘？`,
          detail: readOnly
            ? '挂载模式：只读（本机程序只能读取其中文件，会话断开后自动卸载）。'
            : '挂载模式：可读写（本机程序可修改或删除对端所选目录中的文件，会话断开后自动卸载）。',
          buttons: ['拒绝', '允许挂载'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
          signal
        }), signal);
        return res?.response === 1 && !signal.aborted && currentAllowed();
      },
      send: (packet) => {
        if (currentAllowed()) announce('disk-mount-send', { id, token, packet });
      },
      changed: () => {
        if (currentAllowed()) announce('disk-mount-state', { id, token, state: owner.transport.state() });
      },
      failed: (reason) => {
        if (session === active) announce('disk-mount-error', { id, token, reason });
      }
    });
    session.diskMount = owner;
  }
  const owner = session.diskMount;
  clearTimeout(owner.lease);
  owner.lease = setTimeout(() => closeDiskMount(session, true), 4500);
  owner.transport.refresh();
  return true;
}

function withDiskMount({ id, token } = {}) {
  const session = active;
  const owner = session?.diskMount;
  return session?.id === id && owner?.token === token && diskMountAllowed(session) ? owner : null;
}

function clientLocked() {
  return clientLock.status().locked;
}

function requireUnlockedSettings(revision = clientLockRevision) {
  if (clientLocked() || clientLockPrompt || revision !== clientLockRevision) throw Error('请先解锁客户端以修改设置。');
}

function sameMainFrame(event) {
  return Boolean(win && event.sender === win.webContents && event.senderFrame && event.senderFrame === win.webContents.mainFrame &&
    event.senderFrame.url === DISPLAY_URI);
}

function publishClientLockState() {
  const state = clientLock.status();
  if (state.locked) {
    clearDeviceLogins();
    if (active) closeTcpMapping(active, true);
    if (active) closeDiskMount(active, true);
    stopHostGamepad();
    if (hostOutputMute?.remote) releaseHostOutputMute(hostOutputMute.session);
    if (hostCode) {
      hostCode = undefined;
      announce('pin-cleared');
    }
    if (active?.pairSecret && (active.role === 'host' ? !active.authorized : !active.authenticated)) {
      closeSession('客户端已锁定，待确认的配对已取消。', true);
    }
    if (active?.cliStartTimeout && !active.offerSent) closeSession('客户端已锁定，命令行连接已取消。');
  }
  refreshDesktopStandby();
  announce('client-lock-state', state);
  updateTrayMenu();
  return state;
}

function finishClientLockPrompt(prompt) {
  if (!prompt || clientLockPrompt !== prompt || prompt.closing) return;
  prompt.closing = true;
  clearTimeout(prompt.timer);
  prompt.controller.abort();
  if (prompt.window && !prompt.window.isDestroyed()) prompt.window.destroy();
  clientLockPrompt = undefined;
  if (active?.role === 'host') announce('remote-folder-access', { id: active.id, blocked: false });
  if (!stopping && !quitting && !hostingPaused) startClipboardWatcher(active);
}

function windowExcludedFromCapture(owner, signal) {
  const handle = owner.getNativeWindowHandle();
  if (handle.length !== 8) return Promise.resolve(false);
  return new Promise((resolve) => {
    execFile(inputHelperPath(), ['--capture-excluded', handle.readBigUInt64LE().toString(16)],
      { windowsHide: true, timeout: 1500, signal }, (error) => resolve(!error && !signal.aborted));
  });
}

async function openClientLockPrompt(mode) {
  const state = clientLock.status();
  const allowed = state.locked ? ['unlock'] : state.configured ? ['change', 'remove'] : ['setup'];
  if (!allowed.includes(mode)) throw Error('当前无法执行该安全锁操作。');
  if (clientLockPrompt) {
    if (!process.env.UU_QA_DIR && clientLockPrompt.ready) clientLockPrompt.window?.focus();
    return state;
  }
  if (!win || win.isDestroyed() || stopping || quitting || hostingPaused || protectedDialogActive || localFilePickerActive || displayModeConsentActive ||
      displayModeOwner?.changing || displayModeLockPending || active?.powerInFlight || (active?.role === 'host' && !active.authorized)) {
    throw Error('请完成当前操作后再打开安全锁。');
  }

  const prompt = { mode, controller: new AbortController(), ready: false };
  clientLockPrompt = prompt;
  clientLockRevision++;
  const signal = prompt.controller.signal;
  prompt.timer = setTimeout(() => finishClientLockPrompt(prompt), 120_000);
  stopClipboardWatcher();
  if (active) {
    active.appLaunch?.controller.abort();
    clipboardImages.cancel(active.id);
  }
  if (active?.role === 'host') announce('remote-folder-access', { id: active.id, blocked: true });
  if (active) closeTcpMapping(active, true);
  if (active) closeDiskMount(active, true);
  stopHostGamepad();
  closeRemoteFolderScope(active);
  closeHostInk(active, true);
  try {
    if (!await drainInputForConsent(signal) || signal.aborted) throw Error('输入尚未释放，请重试。');
    const passwordWindow = new BrowserWindow({ parent: win, modal: true, show: false, width: 460, height: 510,
      resizable: false, minimizable: false, maximizable: false, fullscreenable: false, skipTaskbar: true,
      frame: false, transparent: true, backgroundColor: '#00000000',
      webPreferences: { preload: path.join(__dirname, 'client-lock-window-preload.js'),
        partition: 'client-lock-prompt', contextIsolation: true, nodeIntegration: false, sandbox: true, devTools: false } });
    prompt.window = passwordWindow;
    passwordWindow.webContents.session.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
    passwordWindow.webContents.session.setPermissionCheckHandler(() => false);
    passwordWindow.setMenu(null);
    passwordWindow.setContentProtection(true);
    passwordWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    passwordWindow.webContents.on('will-navigate', (event) => event.preventDefault());
    passwordWindow.webContents.on('render-process-gone', () => finishClientLockPrompt(prompt));
    passwordWindow.on('closed', () => finishClientLockPrompt(prompt));
    if (!process.env.UU_QA_DIR) passwordWindow.showInactive();
    const excluded = await windowExcludedFromCapture(passwordWindow, signal);
    if (signal.aborted) throw Error('安全锁窗口已关闭。');
    if (!excluded && active?.role === 'host') throw Error('无法保护密码输入。请先结束被控会话再试。');
    prompt.ready = true;
    await passwordWindow.loadFile(CLIENT_LOCK_PAGE);
    if (!signal.aborted && !process.env.UU_QA_DIR) passwordWindow.show();
    return clientLock.status();
  } catch (error) {
    finishClientLockPrompt(prompt);
    throw error;
  }
}

function bindClientLockIpc() {
  ipcMain.handle('remote:client-lock', async (event, value) => {
    const { action, mode, currentPassword, password, autoLock } = value || {};
    if (sameMainFrame(event)) {
      if (action === 'state') return clientLock.status();
      if (action === 'open') return openClientLockPrompt(mode);
      if (action === 'cancel') {
        finishClientLockPrompt(clientLockPrompt);
        return clientLock.status();
      }
      if (action === 'lock' && !clientLockPrompt) {
        await clientLock.lock();
        return publishClientLockState();
      }
      throw Error('请在安全锁窗口中完成该操作。');
    }
    const prompt = clientLockPrompt;
    if (!prompt?.ready || prompt.closing || !event.senderFrame || event.sender !== prompt.window?.webContents || event.senderFrame !== event.sender.mainFrame ||
        event.senderFrame.url !== CLIENT_LOCK_URI) throw Error('不允许的客户端。');
    if (action === 'state') return { ...clientLock.status(), mode: prompt.mode };
    if (action === 'cancel') {
      setImmediate(() => finishClientLockPrompt(prompt));
      return clientLock.status();
    }
    try {
      const signal = prompt.controller.signal;
      if (action === 'configure' && (prompt.mode === 'setup' || prompt.mode === 'change')) {
        await clientLock.configure({ currentPassword, password, autoLock, lockOnConfigure: prompt.mode === 'setup' }, signal);
      } else if (action === 'unlock' && prompt.mode === 'unlock') await clientLock.unlock(currentPassword ?? password, signal);
      else if (action === 'remove' && prompt.mode === 'remove') await clientLock.remove(currentPassword ?? password, signal);
      else throw Error('该操作与安全锁窗口不匹配。');
    } catch (error) {
      publishClientLockState();
      throw error;
    }
    setImmediate(() => finishClientLockPrompt(prompt));
    return publishClientLockState();
  });
}

function decode(value, length) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw Error('编码无效。');
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value || (length !== undefined && bytes.length !== length)) throw Error('编码无效。');
  return bytes;
}

function samePermissions(first, second) {
  return first.length === second.length && first.every((permission) => second.includes(permission));
}

function rememberedPermissions(peer, permissions) {
  const known = profile.trustedHosts[peer];
  const allowed = known?.authorizedPermissions || known?.permissions;
  return known?.remembered === true && Array.isArray(allowed) && permissions.every((permission) => allowed.includes(permission));
}

function canUseDeviceShortcut({ peer, origin }) {
  return Boolean(profile?.name && origin === profile.origin && canonicalPeer(peer) && peer !== profile.id &&
    rememberedPermissions(peer, ['view']));
}

async function createDeviceShortcut({ peer, name } = {}) {
  const revision = clientLockRevision;
  if (!deviceShortcutsSupported) throw Error('请在 Windows 发行版中创建快捷方式。');
  const descriptor = { peer, origin: profile.origin };
  if (!canUseDeviceShortcut(descriptor)) throw Error('请先配对设备并取得长期观看授权。');
  const selected = await showProtectedDialog(() => dialog.showSaveDialog(win, {
    title: '创建桌面快捷方式',
    defaultPath: path.join(app.getPath('desktop'), shortcutFilename(name)),
    filters: [{ name: 'Windows 快捷方式', extensions: ['lnk'] }],
    properties: ['dontAddToRecent', 'showOverwriteConfirmation']
  }), new AbortController().signal);
  if (!selected || selected.canceled || !selected.filePath) return false;
  requireUnlockedSettings(revision);
  if (!canUseDeviceShortcut(descriptor)) throw Error('配对授权已失效，请重新配对设备。');
  return writeDeviceShortcut(selected.filePath, process.execPath, descriptor, shell.writeShortcutLink);
}

function savedAudioMode(peer) {
  const mode = profile.trustedHosts[peer]?.audioMode;
  return mode === 'silent' || mode === 'separate' ? mode : 'synchronized';
}

function signalBytes(from, to, kind, session, body) {
  return Buffer.from(['uu-signal-v1', from, to, kind, session, body].join('\n'));
}

function pairingProof(secret, from, to, session) {
  return createHmac('sha256', secret).update(['uu-pair-v1', from, to, session].join('\n')).digest();
}

function matchProof(proof, secret, from, to, session) {
  try {
    return timingSafeEqual(decode(proof, 32), pairingProof(secret, from, to, session));
  } catch {
    return false;
  }
}

function publicKey(id) {
  return createPublicKey({ key: Buffer.concat([PUBLIC_PREFIX, decode(id, 32)]), type: 'spki', format: 'der' });
}

function validateOrigin(value) {
  const url = new URL(value);
  const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if ((url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw Error('服务器地址须为 HTTPS 源地址，本机测试支持 HTTP。');
  return url.origin;
}

let savedBootProjection;

function bootProfileProjection(value) {
  if (!value?.name || !value.origin?.startsWith('https:') || value.startupDisplay === null || value.keepSessionOnLock === false) return '';
  const trustedControllers = {};
  for (const [peer, record] of Object.entries(value.trustedControllers || {})) {
    if (!canonicalPeer(peer) || !record?.permissions?.includes('view')) continue;
    trustedControllers[peer] = { permissions: record.permissions.filter((scope) => scope === 'view' || scope === 'input') };
  }
  if (!Object.keys(trustedControllers).length) return '';
  return JSON.stringify({ id: value.id, origin: value.origin, name: value.name, key: value.key, trustedControllers,
    startupDisplay: value.startupDisplay, keepSessionOnLock: value.keepSessionOnLock });
}

function syncBootProfile(value) {
  if (!app.isPackaged || process.env.UU_QA_DIR) return;
  const helper = serviceHelperPath();
  if (!fs.existsSync(helper)) return;
  const projection = bootProfileProjection(value);
  const digest = createHash('sha256').update(projection).digest('hex');
  if (digest === savedBootProjection) return;
  const input = Buffer.from(projection);
  try {
    const result = spawnSync(helper, ['--save-boot-profile'], { input, windowsHide: true, timeout: 4000, stdio: ['pipe', 'ignore', 'ignore'] });
    if (result.status === 2) { savedBootProjection = digest; return; }
    if (result.error || result.status !== 0) throw Error('无法保存开机被控授权，请检查本机的 Own Remote 服务。');
    savedBootProjection = digest;
    if (projection && !app.getLoginItemSettings().openAtLogin) app.setLoginItemSettings({ openAtLogin: true });
  } finally {
    input.fill(0);
  }
}

function persistProfile(value = profile) {
  const file = path.join(app.getPath('userData'), 'identity.bin');
  const staged = file + '.new';
  fs.writeFileSync(staged, safeStorage.encryptString(JSON.stringify(value)));
  syncBootProfile(value);
  fs.renameSync(staged, file);
}

function loadProfile() {
  if (!safeStorage.isEncryptionAvailable()) throw Error('无法使用 Windows DPAPI 保存设备密钥。');
  const file = path.join(app.getPath('userData'), 'identity.bin');
  if (fs.existsSync(file)) {
    profile = JSON.parse(safeStorage.decryptString(fs.readFileSync(file)));
    privateKey = createPrivateKey({ key: decode(profile.key), format: 'der', type: 'pkcs8' });
    return;
  }

  const pair = generateKeyPairSync('ed25519');
  privateKey = pair.privateKey;
  profile = {
    id: pair.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64url'),
    key: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
    origin: '',
    name: '',
    minimizeToTray: true,
    preventSleep: true,
    lockOnDisconnect: false,
    trustedHosts: {},
    trustedControllers: {}
  };
  persistProfile();
}

function restoreStartupHosting() {
  if (allowHosting || !profile.name || profile.startupDisplay === null) return;
  const displays = screen.getAllDisplays();
  if (!displays.length) return;
  const target = profile.startupDisplay ?? String(screen.getPrimaryDisplay().id);
  if (!displays.some((display) => String(display.id) === target)) return;
  selectedDisplay = target;
  allowHosting = true;
}

function deviceOrganization() {
  return profile.deviceOrganizationByOrigin?.[profile.origin] || { groups: {}, assignments: {}, favorites: [] };
}

function hiddenDeviceIds() {
  return profile.hiddenDevicesByOrigin?.[profile.origin] || [];
}

let onlineDeviceIds = new Set();
const LOCAL_DEVICE_LIMIT = 200;

function localDevices() {
  const contacts = profile.contactsByOrigin?.[profile.origin] || {};
  const organization = deviceOrganization();
  const ids = new Set([
    ...Object.keys(contacts), ...Object.keys(profile.trustedHosts), ...Object.keys(profile.trustedControllers),
    ...organization.favorites, ...Object.keys(organization.assignments), ...hiddenDeviceIds()
  ]);
  return [...ids].filter((id) => canonicalPeer(id) && id !== profile.id).map((id) => {
    const host = profile.trustedHosts[id];
    const controller = profile.trustedControllers[id];
    return { id, name: contacts[id] || '设备 · ' + id.slice(-8), online: ready && onlineDeviceIds.has(id),
      paired: !!host, remembered: host?.remembered === true, permissions: host?.permissions,
      authorizedPermissions: host?.authorizedPermissions, audioMode: savedAudioMode(id), macs: host?.macs || [],
      trustedController: !!controller, controllerPermissions: controller?.permissions };
  });
}

function requestDevicePresence() {
  const hidden = new Set(hiddenDeviceIds());
  const peers = localDevices().filter(({ id }) => !hidden.has(id)).slice(0, 2000).map(({ id }) => id);
  return send({ type: 'list', peers });
}

function publishLocalDevices() {
  announce('devices', { devices: localDevices() });
}

function checkedGroupName(value, groups, except) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 24 || /\p{Cc}/u.test(name)) throw Error('填写 1–24 个字符的分组名称。');
  if (['全部设备', '未分组', '新建分组'].includes(name)) throw Error('该名称由设备列表使用。');
  if (Object.entries(groups).some(([id, existing]) => id !== except && existing.toLowerCase() === name.toLowerCase())) {
    throw Error('该名称已被使用。');
  }
  return name;
}

function changeDeviceOrganization({ action, peer, group, name, favorite }) {
  if (!profile.name) throw Error('请先登记设备。');
  const organization = structuredClone(deviceOrganization());
  const { groups, assignments, favorites } = organization;
  if (peer !== undefined && (typeof peer !== 'string' || !idPattern.test(peer) || peer === profile.id)) {
    throw Error('设备标识无效。');
  }
  if ((action === 'rename' || action === 'delete' || (action === 'assign' && group !== null)) &&
      (typeof group !== 'string' || !Object.hasOwn(groups, group))) {
    throw Error('该分组已删除。');
  }
  switch (action) {
    case 'create': {
      const id = randomUUID();
      groups[id] = checkedGroupName(name, groups);
      if (peer) assignments[peer] = id;
      break;
    }
    case 'rename':
      groups[group] = checkedGroupName(name, groups, group);
      break;
    case 'delete':
      delete groups[group];
      for (const [id, assignment] of Object.entries(assignments)) {
        if (assignment === group) delete assignments[id];
      }
      break;
    case 'assign':
      if (!peer) throw Error('设备标识无效。');
      if (group === null) delete assignments[peer];
      else assignments[peer] = group;
      break;
    case 'favorite':
      if (!peer || typeof favorite !== 'boolean') throw Error('设备收藏设置无效。');
      organization.favorites = favorites.filter((id) => id !== peer);
      if (favorite) organization.favorites.push(peer);
      break;
    default:
      throw Error('无效的设备列表操作。');
  }
  const value = { ...profile, deviceOrganizationByOrigin: { ...profile.deviceOrganizationByOrigin, [profile.origin]: organization } };
  persistProfile(value);
  profile = value;
  return organization;
}

function signBytes(bytes) {
  return sign(null, bytes, privateKey).toString('base64url');
}

function send(value) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(value));
  return true;
}

function forward(session, kind, payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = signBytes(signalBytes(profile.id, session.peer, kind, session.id, body));
  return send({ type: 'send', to: session.peer, message: { kind, session: session.id, body, signature } });
}

function diagnosticId(session) {
  return createHash('sha256').update(session.id, 'utf8').digest('hex').slice(0, 12);
}

function stopInput() {
  pendingMouseUpgrade = undefined;
  if (active) active.inputOwner = undefined;
  if (!inputHelper) return;
  const helper = inputHelper;
  inputHelper = undefined;
  if (helper.stdin.writable) {
    if (helper === startupAdminMouse) drainStartupAdminMouse(helper);
    else helper.stdin.end('release\n');
  }
  if (helper.adminMouse) updateTrayMenu();
}

async function drainInputForConsent(signal) {
  revokePreviewInput(active);
  stopInput();
  const drain = inputDrain;
  if (!drain) return true;
  if (signal.aborted) return false;
  let timer;
  let onAbort;
  const cancelled = new Promise((resolve) => {
    onAbort = () => resolve(false);
    signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(onAbort, 1000);
  });
  try {
    return await Promise.race([drain, cancelled]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
  }
}

function clearControllerRecovery(message) {
  if (!controllerRecovery) return;
  const { id, peer, timeout, poll } = controllerRecovery;
  controllerRecovery = undefined;
  clearTimeout(timeout);
  clearInterval(poll);
  if (message) cliFailure = { deviceId: peer, connectionState: 'failed', lastError: message };
  if (message) announce('recovery-ended', { id, message });
}

function closeFileSession(message = '独立文件会话已断开。', notifyPeer = false, peerEnded = false, reason) {
  const session = activeFileSession;
  if (!session) return;
  activeFileSession = undefined;
  closeRemoteFolderScope(session);
  if (!active || active.role !== 'host') closeHostDropWindow();
  clearTimeout(session.recoveryTimeout);
  if (notifyPeer && ready) forward(session, 'close', { reason });
  remoteMedia.close(session.id);
  transfers.close(session.id).catch(() => {});
  announce('closed', { id: session.id, message, peerEnded, reconnecting: false, fileOnly: true });
}

function closeSession(message = '连接已断开。', notifyPeer = false, preserveRecovery = false, peerEnded = false, reason) {
  if (!preserveRecovery) {
    clearControllerRecovery(message);
    hostRecovery = undefined;
  }
  const restoringPrivacy = disablePrivacyScreen();
  stopClipboardWatcher();
  if (!active) return;
  const session = active;
  if (session.loginId) endDeviceLogin(session.loginId);
  stopSessionHdrMedia(session);
  stopSessionCapture(session);
  if (!activeFileSession || activeFileSession.role !== 'host') closeHostDropWindow();
  session.pairingConsent?.abort();
  session.adminMouseConsent?.abort();
  releaseHostOutputMute(session);
  clearTimeout(session.cliStartTimeout);
  closeRemoteFolderScope(session);
  closeTcpMapping(session, false);
  closeDiskMount(session, false);
  stopHostGamepad(session);
  if (session.role === 'host') {
    if (superScreenSlot !== null) void exitSuperScreen().catch(() => {});
    if (wirelessDisplaySlot !== null) void exitWirelessDisplay().catch(() => {});
  }
  if (session.role === 'controller') {
    for (const child of previewWindows.values()) {
      if (!child.isDestroyed()) child.destroy();
    }
    previewWindows.clear();
  }
  closeHostInk(session);
  revokePreviewInput(session, true, false);
  leaveSessionMini(session);
  clearSessionAppsRoute(session);
  active = undefined;
  refreshDesktopStandby();
  session?.finishTurnRequest?.(null);
  if (session.role === 'host' && session.virtualSlots?.size) {
    if (restoringPrivacy) void restoringPrivacy.then(() => releaseHostVirtualDisplays(session));
    else void releaseHostVirtualDisplays(session);
  }
  if (session.role === 'controller' && !session.established && !session.cliCanceled) {
    cliFailure = { deviceId: session.peer, connectionState: 'failed', lastError: message };
  }
  const restoringScreenMode = releaseScreenMode(session);
  clipboardImages.cancel(session.id);
  clearTimeout(session.recoveryTimeout);
  if (notifyPeer && ready) forward(session, 'close', { reason });
  stopInput();
  remoteMedia.close(session.id);
  transfers.close(session.id).catch(() => {});
  if (win && !win.isDestroyed()) {
    if (session.role === 'host' && session.authorized) win.webContents.setBackgroundThrottling(true);
    win.flashFrame(false);
  }
  if (session.role === 'host' && session.authorized && session.established && session.permission.includes('view') &&
      profile?.lockOnDisconnect === true && !stopping && !hostingPaused) {
    const restoringDisplay = restoringPrivacy || restoringScreenMode;
    if (restoringDisplay) lockAfterDisplayRestore(restoringDisplay);
    else lockAfterDisconnect();
  }
  updateTrayMenu();
  announce('closed', { id: session.id, message, peerEnded, reconnecting: controllerRecovery?.id === session.id });
}

function closeAfterSignalingLoss(message, localDisconnect) {
  const session = active;
  if (session?.established && session.reconnectable && !stopping && !hostingPaused) {
    const { id, peer, permission, audioMode, separateAudio, audioRequested } = session;
    const expires = performance.now() + SIGNALING_RECOVERY_MS;
    if (session.role === 'host' && allowHosting && (session.fileOnly || session.tcpOnly || profile.lockOnDisconnect !== true)) {
      hostRecovery = { id, peer, permission, separateAudio, audioRequested, expires };
    } else if (localDisconnect && session.role === 'controller' &&
        rememberedPermissions(peer, session.tcpOnly ? ['input'] : permission)) {
      controllerRecovery = {
        id, peer, permission, audioMode, expires, quickView: session.quickView,
        timeout: setTimeout(() => clearControllerRecovery('自动重连超时，请重新连接设备。'), SIGNALING_RECOVERY_MS),
        poll: setInterval(() => { if (ready) requestDevicePresence(); }, 1000)
      };
    }
  }
  closeSession(message, false, true);
  if (localDisconnect) closeFileSession(message);
}

function saveRemoteAuthorizationChange() {
  try { persistProfile(); } catch {
    announce('notice', { message: '该设备的授权已在本次运行中停用，无法保存设置。' });
  }
  publishLocalDevices();
  requestDevicePresence();
}

function removeRememberedHost(peer) {
  if (!profile.trustedHosts[peer]) return;
  delete profile.trustedHosts[peer];
  saveRemoteAuthorizationChange();
}

function remoteAuthorizationEnded(peer, fileOnly) {
  const message = '被控设备已撤销授权。请重新配对。';
  if (fileOnly) {
    if (activeFileSession?.role === 'controller' && activeFileSession.peer === peer) closeFileSession(message, false, true);
    const host = profile.trustedHosts[peer];
    if (!host) return;
    if (Array.isArray(host.permissions)) host.permissions = host.permissions.filter((scope) => scope !== 'files');
    if (Array.isArray(host.authorizedPermissions)) host.authorizedPermissions = host.authorizedPermissions.filter((scope) => scope !== 'files');
    saveRemoteAuthorizationChange();
    return;
  }
  if (active?.role === 'controller' && active.peer === peer) closeSession(message, false, false, true);
  if (activeFileSession?.role === 'controller' && activeFileSession.peer === peer) closeFileSession(message, false, true);
  if (controllerRecovery?.peer === peer) clearControllerRecovery(message);
  removeRememberedHost(peer);
}

function handleServerSessionEnd(id, reason) {
  if (deviceLogins.has(id)) return endDeviceLogin(id, false);
  const session = findSession(id);
  if (!session) return;
  if (reason === 'windows-desktop-ready' && session === active && session.role === 'controller' &&
      session.windowsBoot && rememberedPermissions(session.peer, ['view'])) {
    const { id, peer, requested: permission, audioMode, quickView } = session;
    controllerRecovery = {
      id, peer, permission, audioMode, quickView, fresh: true,
      expires: performance.now() + SIGNALING_RECOVERY_MS,
      timeout: setTimeout(() => clearControllerRecovery('等待 Windows 桌面启动超时，请重新连接。'), SIGNALING_RECOVERY_MS),
      poll: setInterval(() => { if (ready) requestDevicePresence(); }, 1000)
    };
    closeSession('Windows 已登录，正在连接桌面…', false, true, true);
    requestDevicePresence();
  } else if (reason === 'device-revoked') {
    const peer = session.peer;
    const message = '信令服务器已撤销远端设备。';
    if (activeFileSession?.peer === peer) closeFileSession(message, false, true);
    if (active?.peer === peer) closeSession(message, false, false, true);
    if (controllerRecovery?.peer === peer) clearControllerRecovery(message);
    if (hostRecovery?.peer === peer) hostRecovery = undefined;
    removeRememberedHost(peer);
  } else if (reason === 'expired') {
    if (session.fileOnly) closeFileSession('远端会话已过期。', false, true);
    else closeSession('远端会话已过期。', false, false, true);
  } else {
    const message = '远端设备已离线、被撤销或会话已过期。';
    if (session.fileOnly) closeFileSession(message, false, true);
    else closeAfterSignalingLoss(message, false);
  }
}

function openController(peer, pin, permissions, audioMode, recoverFrom, quickView = false) {
  if (!ready || !idPattern.test(peer) || peer === profile.id) throw Error('设备离线或标识无效。');
  const requested = sessionPermissions(permissions);
  const fileOnly = isFileOnly(requested);
  const tcpOnly = isTcpOnly(requested);
  const dataOnly = fileOnly || tcpOnly;
  if (fileOnly) {
    if (activeFileSession) throw Error('已有正在运行的独立文件传输会话。');
  } else if (active) {
    throw Error('已有正在运行的远程会话。');
  }
  const effectiveAudioMode = dataOnly ? undefined : audioMode === undefined ? savedAudioMode(peer) : validateAudioMode(audioMode);
  const suppliedPin = typeof pin === 'string' && pin.trim();
  if (suppliedPin && (clientLocked() || clientLockPrompt)) throw Error('请先解锁客户端再使用配对码。');
  if (quickView && (suppliedPin || !samePermissions(requested, ['view']))) throw Error('一键观看需要已授权的设备。');
  let secret;
  if (fileOnly) {
    if (suppliedPin || !rememberedPermissions(peer, requested)) throw Error('独立文件传输需要设备已长期授权文件传输。');
  } else if (tcpOnly) {
    if (suppliedPin || !rememberedPermissions(peer, ['input'])) throw Error('独立端口映射需要设备已长期授权操控权限。');
  } else if (suppliedPin) {
    try { secret = decode(suppliedPin, 16); }
    catch { throw Error('配对码格式无效，请填写被控电脑生成的完整配对码。'); }
  } else if (!rememberedPermissions(peer, requested)) {
    throw Error('请填写被控电脑生成的配对码，以授权请求的权限。');
  }
  const id = randomBytes(16).toString('base64url');
  if (!fileOnly) cliFailure = undefined;
  const created = { peer, id, role: 'controller', requested, permission: [], fileOnly, tcpOnly, audioMode: effectiveAudioMode, pairSecret: secret,
    wantsRelayFallback: !dataOnly && profile.relayFallbackEnabled === true,
    authenticated: false, localCandidates: [], recoverFrom, quickView };
  if (fileOnly) activeFileSession = created;
  else {
    clearDeviceLogins();
    active = created;
  }
  return created;
}

function recoverController(devices) {
  const recovery = controllerRecovery;
  if (!recovery) return;
  const target = devices.find((device) => device.id === recovery.peer);
  const remaining = recovery.expires - performance.now();
  if (!target || active || stopping || hostingPaused || remaining <= 0 ||
      !rememberedPermissions(recovery.peer, isTcpOnly(recovery.permission) ? ['input'] : recovery.permission)) {
    clearControllerRecovery('自动重连已结束，请重新连接设备。');
    return;
  }
  if (!target.online) return;
  const session = openController(recovery.peer, '', recovery.permission, recovery.audioMode, recovery.fresh ? undefined : recovery.id, recovery.quickView);
  clearControllerRecovery();
  session.recoveryExpires = recovery.expires;
  session.recoveryTimeout = setTimeout(() => {
    if (active === session) closeSession('自动重连超时，请重新连接设备。', true);
  }, remaining);
  announce('recover', { id: session.id, recoverFrom: recovery.id, peer: session.peer,
    permissions: session.requested, directOnly: true, audioMode: session.audioMode, diagnosticId: diagnosticId(session) });
}

function finishCliDeviceQuery(devices) {
  const query = cliDeviceQuery;
  if (!query) return;
  cliDeviceQuery = undefined;
  clearTimeout(query.timer);
  query.resolve(devices);
}

function queryCliDevices() {
  if (!ready) return Promise.resolve(localDevices());
  if (cliDeviceQuery) return cliDeviceQuery.promise;
  const query = {};
  query.promise = new Promise((resolve) => { query.resolve = resolve; });
  cliDeviceQuery = query;
  query.timer = setTimeout(() => finishCliDeviceQuery(null), 3000);
  try { if (!requestDevicePresence()) finishCliDeviceQuery(localDevices()); }
  catch { finishCliDeviceQuery(null); }
  return query.promise;
}

async function dispatchCli({ command, deviceId }) {
  if (stopping || !profile) return cliResult(3, '远程客户端未运行。');
  if (command === 'echo') return cliResult(0, 'pong');
  if (command === 'status') {
    return cliResult(0, '已查询客户端状态。', {
      serviceStatus: 'running', networkStatus: ready ? 'online' : ws ? 'connecting' : 'offline',
      isLoggedIn: Boolean(profile.name)
    });
  }
  const outgoing = active?.role === 'controller' ? active : undefined;
  if (command === 'device-status') {
    const connection = outgoing ? {
      deviceId: outgoing.peer, connectionState: outgoing.established && !outgoing.restartPending ? 'connected' : 'connecting'
    } : controllerRecovery ? { deviceId: controllerRecovery.peer, connectionState: 'connecting' } : cliFailure;
    return cliResult(0, '已查询远控连接。', { connections: connection ? [connection] : [] });
  }
  if (command === 'device-disconnect') {
    const target = outgoing || controllerRecovery;
    if (deviceId && target?.peer !== deviceId && (target || cliFailure?.deviceId !== deviceId)) {
      return cliResult(4, '此设备没有本机发起的远控连接。');
    }
    if (outgoing) {
      outgoing.cliCanceled = true;
      closeSession('已通过命令行断开连接。', outgoing.offerSent === true);
    } else if (controllerRecovery) {
      clearControllerRecovery('已通过命令行取消重连。');
    }
    cliFailure = undefined;
    return cliResult(0, target ? '已断开远控连接。' : '当前没有本机发起的远控连接。', {
      deviceId: target?.peer || deviceId, disconnected: Boolean(target)
    });
  }
  const cliDevices = await queryCliDevices();
  if (!cliDevices || stopping) return cliResult(8, '设备状态暂不可用，请稍后重试。');
  const hidden = new Set(hiddenDeviceIds());
  if (command === 'device-list') {
    const items = cliDevices.filter((device) => device.id !== profile.id && !hidden.has(device.id)).map((device) => {
      const permissions = profile.trustedHosts[device.id]?.permissions;
      const isAuthorized = rememberedPermissions(device.id, ['view']) && Array.isArray(permissions) && permissions.includes('view');
      return { deviceId: device.id, name: device.name, isOnline: device.online, isAuthorized,
        permissions: isAuthorized ? permissions.filter((scope) => rememberedPermissions(device.id, [scope])) : [] };
    });
    return cliResult(0, '已查询设备。', { items });
  }
  if (command !== 'device-connect') return cliResult(2, '命令无效。');
  if (deviceId === profile.id) return cliResult(4, '当前设备无法连接自身。');
  const device = cliDevices.find(({ id }) => id === deviceId);
  if (!device || hidden.has(deviceId)) return cliResult(4, '没有找到此设备。');
  if (!device.online) return cliResult(5, '设备离线。');
  const permissions = profile.trustedHosts[deviceId]?.permissions;
  if (!Array.isArray(permissions) || !permissions.includes('view') || !rememberedPermissions(deviceId, permissions)) {
    return cliResult(6, '请先在客户端完成配对并保存被控电脑授权。');
  }
  if (clientLocked() || clientLockPrompt) return cliResult(9, '请先在客户端解锁，再从命令行发起连接。');
  if (!cliRendererReady || !win || win.isDestroyed() || active || controllerRecovery || hostingPaused ||
      localFilePickerActive || protectedDialogActive || displayModeConsentActive || displayModeOwner?.releasing || displayModeLockPending) {
    return cliResult(7, '客户端暂时无法发起连接，请结束当前操作后重试。');
  }
  const session = openController(deviceId, '', permissions);
  hostRecovery = undefined;
  session.cliStartTimeout = setTimeout(() => {
    if (active === session && !session.offerSent) closeSession('客户端未能发起命令行连接，请重试。');
  }, 10_000);
  announce('cli-connect', { id: session.id, peer: session.peer, permissions: session.requested,
    directOnly: true, audioMode: session.audioMode, diagnosticId: diagnosticId(session) });
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  return cliResult(0, '已提交远控连接。', { deviceId, connectionState: 'connecting' });
}

function validPreferredDisplay(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 && !/[\x00-\x1f]/.test(value);
}

function pointOutsideBounds(point, bounds) {
  return Boolean(point && bounds &&
    Number.isFinite(point.x) && Number.isFinite(point.y) &&
    Number.isFinite(bounds.x) && Number.isFinite(bounds.y) &&
    Number.isFinite(bounds.width) && Number.isFinite(bounds.height) &&
    (point.x < bounds.x || point.x >= bounds.x + bounds.width ||
      point.y < bounds.y || point.y >= bounds.y + bounds.height));
}

function nativeCaptureBinary() {
  return app.isPackaged ? path.join(process.resourcesPath, 'uu-native-capture.exe') :
    path.join(__dirname, '..', 'build', 'native-capture', 'Release', 'uu-native-capture.exe');
}

function stopDesktopStandby() {
  desktopStandby?.worker.stop();
  desktopStandby = undefined;
}

// Keep one idle GPU context for an already paired controller. The worker waits
// for explicit activation and rechecks display geometry and color before capture.
function refreshDesktopStandby() {
  if (active || !ready || !allowHosting || hostingPaused || windowsSessionLocked || stopping ||
      !selectedDisplay || clientLocked() || process.env.UU_QA_DIR || !sharedTexture?.importSharedTexture ||
      !prepareNativeDesktop || !Object.values(profile.trustedControllers).some(v => v?.permissions?.includes('view'))) {
    stopDesktopStandby();
    return;
  }
  if (desktopStandby?.display === selectedDisplay) return;
  stopDesktopStandby();
  try {
    const monitor = findDisplay(selectedDisplay);
    const binary = nativeCaptureBinary();
    if (!monitor || !fs.existsSync(binary)) return;
    const [x, y, width, height] = physicalDisplayBounds(monitor);
    desktopStandby = { display: selectedDisplay,
      worker: prepareNativeDesktop(binary, { x, y, width, height }, undefined, true) };
  } catch { /* The regular desktop capture remains available. */ }
}

function claimStandby(display) {
  if (desktopStandby?.display !== display || !desktopStandby?.worker.ready()) return;
  const worker = desktopStandby.worker;
  desktopStandby = undefined;
  return worker;
}

function prepareLoginCapture(login) {
  if (process.env.UU_QA_DIR || !sharedTexture?.importSharedTexture || !prepareNativeDesktop ||
      [...deviceLogins.values()].some(other => other.capture)) return;
  const preferred = profile.trustedControllers[login.peer]?.preferredDisplay;
  const display = preferred && findDisplay(preferred) ? preferred : selectedDisplay;
  const monitor = findDisplay(display);
  const binary = nativeCaptureBinary();
  if (!monitor || !fs.existsSync(binary)) return;
  const [x, y, width, height] = physicalDisplayBounds(monitor);
  try {
    // Leave the idle worker attached to the screen until a signed offer arrives.
    // Abandoning a data-only login must not discard the next click's warm source.
    if (desktopStandby?.display !== display) {
      login.capture = prepareNativeDesktop(binary, { x, y, width, height });
    }
    login.display = display;
    if ((login.quality?.hdr || (login.avc && (!login.quality?.height || login.quality.height >= login.maxHeight))) &&
        [720, 1080, 1440, 2160].includes(login.maxHeight) && fs.existsSync(hdrMediaBinary())) {
      const servers = stunServers(profile.origin).map(url => ({ urls: [url] }));
      login.hdr = prepareHdrMedia(hdrMediaBinary(), { servers, relay: false,
        ...hdrSource(monitor, login.quality, login.maxHeight) });
    }
  } catch { /* A cold desktop capture is still available on activation. */ }
}

function endDeviceLogin(id, notify = true, promoted = false) {
  const login = deviceLogins.get(id);
  if (!login) return;
  clearTimeout(login.timer);
  login.capture?.stop();
  login.hdr?.stop();
  deviceLogins.delete(id);
  if (!promoted) announce('login-ended', { id });
  if (notify && ready) forward(login, 'close', {});
}

function clearDeviceLogins(peer) {
  for (const login of deviceLogins.values()) {
    if (!peer || login.peer === peer) endDeviceLogin(login.id);
  }
}

function canEnumeratePeerInterfaces() {
  return Boolean(active) || [...deviceLogins.values()].some(login => canLogin(login.peer));
}

function canLogin(peer) {
  return ready && allowHosting && !hostingPaused && !windowsSessionLocked && !clientLocked() &&
    !clientLockPrompt && !active && selectedDisplay && profile.trustedControllers[peer]?.permissions.includes('view');
}

function prepareDeviceLogin(peer, id, payload, now) {
  if (!canLogin(peer) || !hasFileOnlySdp(payload.sdp) || !Array.isArray(payload.permissions) || payload.permissions.length ||
      payload.proof !== undefined || payload.restart || payload.recoverFrom !== undefined ||
      deviceLogins.size >= 4 || payload.sdp.length > 16384) {
    forward({ peer, id }, 'close', {});
    return;
  }
  const fingerprint = fingerprints(payload.sdp, true);
  if (fingerprint.includes(',')) return;
  const previous = [...deviceLogins.values()].find((entry) => entry.peer === peer);
  if (previous && now - previous.created < 2000) {
    forward({ peer, id }, 'close', {});
    return;
  }
  if (previous) endDeviceLogin(previous.id);
  seenOffers.set(id, now + PAPERTRAIL_MS);
  const login = { peer, id, fingerprint, created: now,
    quality: payload.prepareAvc === true ? verifiedQuality(payload.prepareHdr) : startupVideoQuality(payload.prepareHdr, { allowHdr: true }), maxHeight: payload.maxHeight,
    avc: payload.prepareAvc === true && nativeAvcQuality(payload.prepareHdr),
    challenge: randomBytes(16).toString('base64url'),
    timer: setTimeout(() => endDeviceLogin(id), 60000) };
  login.timer.unref();
  deviceLogins.set(id, login);
  announce('login-offer', { id, sdp: partitionDescription(payload.sdp, false, true).sdp });
}

async function permitHost(from, message, payload) {
  const issuedAt = payload.issuedAt;
  const now = Date.now();
  for (const [key, expires] of seenOffers) {
    if (expires <= now) seenOffers.delete(key);
  }
  if (!Number.isSafeInteger(issuedAt) || Math.abs(now - issuedAt) > 60_000) return;
  if (seenOffers.has(message.session) || seenOffers.size >= 1024) return;
  if (payload.directOnly !== true) {
    forward({ peer: from, id: message.session }, 'close', { reason: 'direct-only-required' });
    return;
  }

  if (payload.deviceLogin === true) return prepareDeviceLogin(from, message.session, payload, now);
  const controller = profile.trustedControllers[from];
  const permissions = sessionPermissions(payload.permissions);
  const fileOnly = isFileOnly(permissions);
  const tcpOnly = isTcpOnly(permissions);
  const dataOnly = fileOnly || tcpOnly;
  const separateAudio = payload.separateAudio === true;
  const cursorOffer = !dataOnly && permissions.includes('view') && payload.cursorOverlay === true;
  const offerFingerprint = fingerprints(payload.sdp, dataOnly);
  const audioRequested = !dataOnly && receivesAudio(payload.sdp);
  const pin = hostCode;
  const hasPin = !dataOnly && !clientLocked() && !clientLockPrompt && !!pin && pin.expires > now &&
    matchProof(payload.proof, pin.secret, from, profile.id, message.session);
  const recovering = payload.recoverFrom !== undefined;
  const ticket = hostRecovery;
  const validRecovery = recovering && ticket?.id === payload.recoverFrom && ticket.peer === from &&
    performance.now() < ticket.expires && !hasPin && (dataOnly || profile.lockOnDisconnect !== true) &&
    ticket.separateAudio === separateAudio && ticket.audioRequested === audioRequested && samePermissions(ticket.permission, permissions) &&
    controller && (tcpOnly ? controller.permissions.includes('input') : permissions.every((permission) => controller.permissions.includes(permission)));
  const hasGrant = Array.isArray(controller?.permissions) &&
    controller.permissions.includes(fileOnly ? 'files' : tcpOnly ? 'input' : 'view');
  const lockedHost = windowsSessionLocked && !dataOnly && hasGrant && payload.proof === undefined;
  const allowLockedHost = lockedHost && profile.keepSessionOnLock !== false;
  if (!hasPin && payload.proof === undefined && !hasGrant) {
    forward({ peer: from, id: message.session }, 'close', { reason: 'authorization-revoked' });
    return;
  }
  if (lockedHost && allowHosting && !allowLockedHost) {
    forward({ peer: from, id: message.session }, 'close', { reason: 'windows-locked' });
    return;
  }
  if (!acceptsSeparateAudio(payload.sdp, dataOnly, payload.separateAudio) ||
      !allowHosting || (hostingPaused && !allowLockedHost) || (fileOnly ? activeFileSession : active) ||
      clientLockPrompt || localFilePickerActive || displayModeConsentActive ||
      displayModeOwner?.releasing || displayModeLockPending ||
      (!dataOnly && !selectedDisplay) || payload.restart === true ||
      (recovering && !validRecovery) || (!hasPin && (!hasGrant || payload.proof !== undefined))) {
    forward({ peer: from, id: message.session }, 'close', {});
    return;
  }

  if (payload.loginId !== undefined) {
    const login = deviceLogins.get(payload.loginId);
    if (!login || login.peer !== from || !login.confirmed || login.challenge !== payload.loginChallenge ||
        login.fingerprint !== offerFingerprint || dataOnly || hasPin || recovering || !canLogin(from) ||
        now - login.created >= 60000) {
      forward({ peer: from, id: message.session }, 'close', { reason: 'login-expired' });
      return;
    }
  }
  if (!fileOnly) {
    hostRecovery = undefined;
    clearControllerRecovery('正在处理新的远程连接。');
  }
  const requestedDisplay = !dataOnly && !hasPin && hasGrant && validPreferredDisplay(payload.preferredDisplay) &&
    findDisplay(payload.preferredDisplay) ? payload.preferredDisplay : undefined;
  const rememberedDisplay = !dataOnly && !hasPin && hasGrant && !requestedDisplay &&
    validPreferredDisplay(controller?.preferredDisplay) && findDisplay(controller.preferredDisplay)
    ? controller.preferredDisplay : undefined;
  const session = {
    id: message.session,
    peer: from,
    role: 'host',
    offerFingerprint,
    requested: permissions,
    permission: [],
    fileOnly,
    tcpOnly,
    separateAudio,
    cursorOffer,
    audioRequested,
    secureDesktop: allowLockedHost,
    relayFallback: !dataOnly && profile.relayFallbackEnabled === true && payload.relayFallback === true,
    pairSecret: hasPin ? pin.secret : undefined,
    recoverFrom: recovering ? ticket.id : undefined,
    screen: dataOnly ? undefined : (requestedDisplay || rememberedDisplay || selectedDisplay),
    authorized: false,
    restartAdmissions: [],
    incoming: []
  };
  if (payload.loginId !== undefined) {
    const login = deviceLogins.get(payload.loginId);
    login.activating = session;
    session.loginId = login.id;
  }
  seenOffers.set(session.id, now + PAPERTRAIL_MS);
  if (fileOnly) activeFileSession = session;
  else active = session;
  if (!hasPin) {
    session.permission = tcpOnly
      ? (controller.permissions.includes('input') ? ['tcp'] : [])
      : permissions.filter((permission) => controller.permissions.includes(permission));
  } else {
    const admission = new AbortController();
    session.pairingConsent = admission;
    const signal = admission.signal;
    try {
      const requested = permissions.includes('input') ? '观看、操控' : '观看';
      const description = [requested, permissions.includes('clipboard') && '文本剪贴板', permissions.includes('files') && '文件传输'].filter(Boolean).join('、');
      const response = await dialog.showMessageBox(win, {
        type: 'question',
        title: '确认本次设备配对',
        message: '一台设备请求远程连接',
        detail: '设备公钥尾号 ' + from.slice(-10) + '。请求' + description + '。勾选下方选项后，该设备可以在本机开启被控期间直接连接，权限以你本次确认的为准。',
        buttons: permissions.includes('input') ? ['拒绝', '仅观看', '允许操控'] : ['拒绝', '仅观看'],
        defaultId: 0,
        cancelId: 0,
        checkboxLabel: '信任这台设备，允许以后免配对码连接',
        checkboxChecked: false,
        noLink: true, signal
      });
      if (active !== session || signal.aborted || clientLocked() || !allowHosting || hostCode !== pin || pin.expires <= Date.now()) {
        if (active === session) closeSession('设备配对已过期。', true);
        return;
      }
      if (!response.response) {
        closeSession('已拒绝新的设备连接。', true);
        return;
      }
      session.permission = response.response === 2 ? ['view', 'input'] : ['view'];
      if (permissions.includes('clipboard')) {
        const clipboardApproval = await dialog.showMessageBox(win, {
          type: 'question', title: '文本剪贴板', message: '允许这台设备向本机写入文本剪贴板？',
          detail: '你也可以在连接内主动向它发送本机的文本剪贴板。',
          buttons: ['拒绝', '允许'], defaultId: 0, cancelId: 0, noLink: true, signal
        });
        if (active !== session || signal.aborted || clientLocked() || !allowHosting || hostCode !== pin || pin.expires <= Date.now()) {
          if (active === session) closeSession('设备配对已过期。', true);
          return;
        }
        if (clipboardApproval.response === 1) session.permission.push('clipboard');
      }
      if (permissions.includes('files')) {
        const fileApproval = await dialog.showMessageBox(win, {
          type: 'question', title: '文件传输', message: '允许和这台设备双向传输文件？',
          detail: '每次发送或保存时还需在本机选择文件。',
          buttons: ['拒绝', '允许'], defaultId: 0, cancelId: 0, noLink: true, signal
        });
        if (active !== session || signal.aborted || clientLocked() || !allowHosting || hostCode !== pin || pin.expires <= Date.now()) {
          if (active === session) closeSession('设备配对已过期。', true);
          return;
        }
        if (fileApproval.response === 1) session.permission.push('files');
      }
      if (response.checkboxChecked || controller) {
        if (response.checkboxChecked) profile.trustedControllers[from] = { permissions: session.permission.slice() };
        else delete profile.trustedControllers[from];
        try { persistProfile(); }
        catch (error) {
          if (controller) profile.trustedControllers[from] = controller;
          else delete profile.trustedControllers[from];
          throw error;
        }
        publishLocalDevices();
        requestDevicePresence();
        if (activeFileSession?.role === 'host' && activeFileSession.peer === from &&
            !profile.trustedControllers[from]?.permissions.includes('files')) {
          closeFileSession('该设备的长期文件传输授权已结束。', true, false, 'authorization-revoked');
        }
      }
      hostCode = undefined;
      announce('pin-cleared');
    } catch {
      if (active === session) closeSession('无法确认新的设备连接。', true);
      return;
    } finally {
      session.pairingConsent = undefined;
    }
  }
  session.authorized = true;
  if (!dataOnly && (!await applyDefaultPrivacy(session) || active !== session)) return;
  if (payload.loginId !== undefined) {
    const login = deviceLogins.get(payload.loginId);
    if (login?.activating !== session || !canShareScreen(session) ||
        session.secureDesktop || clientLocked() || !profile.trustedControllers[from]?.permissions.includes('view')) {
      closeSession('预连接已失效。', true, false, false, 'login-expired');
      return;
    }
    if (session.cursorOffer && login.display === session.screen && login.capture?.ready()) {
      session.preparedCapture = login.capture;
      login.capture = undefined;
    }
    const requested = payload.initialQuality ?? autoQuality;
    const matchAvc = login.avc && nativeAvcQuality(requested) &&
      (!requested.height || requested.height >= login.maxHeight);
    if (login.hdr && login.display === session.screen && (matchAvc || (payload.initialQuality?.hdr === true &&
        verifiedHdrRequest(payload.initialHdr)?.maxHeight === login.maxHeight))) {
      session.preparedHdr = login.hdr;
      login.hdr = undefined;
    }
    endDeviceLogin(login.id, true, true);
  }
  if (!dataOnly) {
    if (!hasPin && !session.preparedCapture && !session.secureDesktop && session.cursorOffer &&
        !clientLocked() && !privacyScreen && canShareScreen(session)) {
      session.preparedCapture = claimStandby(session.screen);
    }
    stopDesktopStandby();
    clearDeviceLogins();
  }
  win.webContents.setBackgroundThrottling(false);
  startClipboardWatcher(session);
  if (!win.isFocused()) win.flashFrame(true);
  if (Notification.isSupported()) new Notification({ title: '远程桌面', body: fileOnly
    ? '已连接文件传输。打开客户端可结束会话。'
    : tcpOnly
      ? '已连接独立 TCP 端口映射（无画面）。打开客户端可结束会话。'
      : session.secureDesktop ? '已配对的设备正在等待 Windows 解锁。'
        : '这台电脑已开始共享屏幕。打开客户端可结束会话。' }).show();
  const { sdp } = partitionDescription(payload.sdp, false, true);
  const eligibleForStartupQuality = !hasPin && !dataOnly && session.permission.includes('view');
  const initialHdr = eligibleForStartupQuality && !session.secureDesktop && payload.initialQuality?.hdr === true
    ? verifiedHdrRequest(payload.initialHdr) : undefined;
  const initialQuality = eligibleForStartupQuality
    ? startupVideoQuality(payload.initialQuality, { allowHdr: Boolean(initialHdr) }) : undefined;
  session.initialQuality = initialQuality;
  session.initialHdr = initialQuality?.hdr ? initialHdr : undefined;
  // Overlap local encoder and ICE setup with the initial desktop capture. The
  // offer stays here until the signed answer confirms this exact HDR request.
  if (session.initialHdr && canShareScreen(session) && !clientLocked() && !process.env.UU_QA_DIR) {
    openSessionHdrMedia(session, initialHdr.request, initialQuality, initialHdr.maxHeight, false, true);
  }
  session.offerAnnounced = true;
  announce('host-offer', { id: session.id, peer: from, sdp, display: session.screen,
    permissions: session.permission, directOnly: true, relayFallback: session.relayFallback, separateAudio, audioRequested, cursorOffer,
    initialQuality, initialHdr: session.initialHdr, loginId: session.loginId, nativePrepared: !!session.preparedCapture,
    coldNative: !session.loginId && !!session.preparedCapture,
    // On short signaling paths the encoder can start sooner with a live track in the answer.
    captureBeforeAnswer: signalingRttMs < 100 && payload.fastSignaling === true,
    secureDesktop: session.secureDesktop, privacyActive: privacyScreen?.session === session && privacyScreen.enabled, diagnosticId: diagnosticId(session) });
  for (const candidate of session.incoming) announce('candidate', { id: session.id, candidate });
  session.incoming = [];
}

function fingerprints(sdp, fileOnly = false) {
  if (typeof sdp !== 'string' || sdp.length > 160000) throw Error('信令描述无效。');
  if (fileOnly && !hasFileOnlySdp(sdp)) throw Error('文件传输会话需要仅含数据通道的描述。');
  const entries = [...sdp.matchAll(/^a=fingerprint:sha-256 ([0-9a-f]{2}(?::[0-9a-f]{2}){31})\r?$/gim)];
  if (!entries.length) throw Error('信令缺少证书指纹。');
  return [...new Set(entries.map((entry) => entry[1].toUpperCase()))].sort().join(',');
}

async function receiveSignal(from, message) {
  if (!idPattern.test(from) || from === profile.id || !message || !kinds.has(message.kind) ||
      !sessionPattern.test(message.session) || typeof message.body !== 'string' || message.body.length > 225000 ||
      !verify(null, signalBytes(from, profile.id, message.kind, message.session, message.body), publicKey(from), decode(message.signature, 64))) return;
  const payload = JSON.parse(decode(message.body).toString('utf8'));
  if (!payload || typeof payload !== 'object') return;
  if (message.kind === 'wol') {
    const mac = normalizeMac(payload.mac);
    const issuedAt = payload.issuedAt;
    const now = Date.now();
    let ok = false;
    if (profile.wolRelayAllowed === true && profile.trustedControllers[from] && mac &&
        Number.isSafeInteger(issuedAt) && Math.abs(now - issuedAt) <= 60_000 && !seenOffers.has('wol:' + message.session)) {
      seenOffers.set('wol:' + message.session, now + PAPERTRAIL_MS);
      try {
        await sendMagicPacket(mac);
        ok = true;
      } catch {}
    }
    forward({ peer: from, id: message.session }, 'wol-result', { ok, mac: mac || '', issuedAt: Date.now() });
    return;
  }
  if (message.kind === 'wol-result') {
    announce('notice', {
      message: payload.ok === true
        ? `代理设备已成功广播远程开机包（${payload.mac || ''}）。`
        : '代理设备拒绝或未能发送唤醒包（请检查其代理授权与局域网状态）。'
    });
    return;
  }
  const login = deviceLogins.get(message.session);
  if (login) {
    if (login.peer !== from) return;
    if (message.kind === 'close') endDeviceLogin(login.id, false);
    else if (message.kind === 'candidate' && canLogin(from) && payload.candidate?.candidate?.length <= 2048 &&
        isDirectUdpCandidate(payload.candidate.candidate)) {
      announce('login-candidate', { id: login.id, candidate: payload.candidate });
    }
    return;
  }
  const session = findSession(message.session);

  if (message.kind === 'offer' && !session) {
    await permitHost(from, message, payload);
    return;
  }
  if (!session || session.peer !== from || session.id !== message.session) return;

  if (message.kind === 'close') {
    if (session.role === 'controller' && payload.reason === 'authorization-revoked') {
      remoteAuthorizationEnded(from, session.fileOnly);
      return;
    }
    const initialRejection = session.role === 'controller' && !session.authenticated;
    let reason = '对方已断开连接。';
    if (initialRejection) {
      if (payload.reason === 'direct-only-required') reason = '对端要求 P2P UDP 直连，请更新远程客户端。';
      else if (payload.reason === 'windows-locked') reason = '被控电脑已锁定，请在电脑上解锁 Windows 后重试。';
      else if (session.fileOnly) reason = '对端未接受文件传输，请检查其被控状态和文件授权。';
      else if (session.tcpOnly) reason = '对端未接受独立端口映射，请检查其被控状态和操控授权。';
      else reason = '被控电脑未接受连接，请检查其被控状态和客户端版本。';
    }
    if (session === activeFileSession) closeFileSession(reason, false, true);
    else closeSession(reason, false, false, true);
  } else if (message.kind === 'candidate') {
    if (!payload.candidate || typeof payload.candidate.candidate !== 'string' || payload.candidate.candidate.length > 2048) return;
    if (!(session.usingRelay ? isRelayUdpCandidate : isDirectUdpCandidate)(payload.candidate.candidate)) return;
    if (session.role === 'host' && !session.offerAnnounced) {
      if (session.incoming.length < 64) session.incoming.push(payload.candidate);
    } else {
      announce('candidate', { id: session.id, candidate: payload.candidate });
    }
  } else if (message.kind === 'offer' && session.role === 'host' && session.authorized && payload.restart === true) {
    const turn = payload.turn === true;
    if ((turn ? payload.directOnly !== false || !session.relayFallback : payload.directOnly !== true || payload.turn !== false) ||
        (session.usingRelay && !turn) || !session.directRestart || session.restartPending ||
        !allowHosting || (hostingPaused && !session.secureDesktop) || payload.proof !== undefined || payload.recoverFrom !== undefined) return;
    if (!Number.isSafeInteger(payload.issuedAt) || Math.abs(Date.now() - payload.issuedAt) > 60_000 ||
        payload.issuedAt <= (session.lastRestartTime || 0)) return;
    if ((payload.separateAudio === true) !== session.separateAudio ||
        (!(session.fileOnly || session.tcpOnly) && receivesAudio(payload.sdp) !== session.audioRequested) ||
        !acceptsSeparateAudio(payload.sdp, session.fileOnly || session.tcpOnly, payload.separateAudio)) return;
    if (!samePermissions(session.requested, sessionPermissions(payload.permissions)) ||
        fingerprints(payload.sdp, session.fileOnly || session.tcpOnly) !== session.offerFingerprint) return;
    if (!admitIceRestart(session.restartAdmissions, performance.now())) return;
    session.restartPending = true;
    stopSessionHdrMedia(session, true);
    releaseHostOutputMute(session);
    session.appRouteGeneration = (session.appRouteGeneration || 0) + 1;
    session.remoteFolderRouteVerified = false;
    closeRemoteFolderScope(session);
    closeHostInk(session, true);
    revokePreviewInput(session);
    clearSessionAppsRoute(session);
    closeTcpMapping(session, true);
    closeDiskMount(session, true);
    stopHostGamepad(session);
    session.lastRestartTime = payload.issuedAt;
    session.usingRelay = turn;
    const { sdp } = partitionDescription(payload.sdp, false, !turn, turn);
    announce('restart-offer', { id: session.id, sdp, turn });
  } else if (message.kind === 'answer' && session.role === 'controller') {
    const receivedFingerprint = fingerprints(payload.sdp, session.fileOnly || session.tcpOnly);
    if (session.answerFingerprint && payload.restart !== true) return;
    if (payload.restart === true &&
        (!session.answerFingerprint || receivedFingerprint !== session.answerFingerprint || !session.restartPending ||
         !Number.isSafeInteger(payload.issuedAt) || Math.abs(Date.now() - payload.issuedAt) > 60_000 ||
         payload.issuedAt <= (session.lastRestartTime || 0))) return;
    if (payload.directOnly !== !session.usingRelay || (session.usingRelay && payload.turn !== true)) {
      closeSession('被控电脑返回的连接方式与本次协商不符。', true);
      return;
    }
    let separateAudio;
    try {
      separateAudio = confirmedSeparateAudio(payload.sdp, session.audioMode, payload.separateAudio);
    } catch (error) {
      closeSession(error.message, true);
      return;
    }
    if (payload.restart === true && separateAudio !== session.separateAudioApplied) {
      closeSession('恢复连接时音画模式发生变化。', true);
      return;
    }
    if (!session.answerFingerprint && session.pairSecret &&
        !matchProof(payload.proof, session.pairSecret, from, profile.id, session.id)) {
      closeSession('被控端未通过配对验证。', true);
      return;
    }
    const granted = sessionPermissions(payload.permissions);
    const windowsBoot = payload.windowsBoot === true;
    if (windowsBoot && (session.fileOnly || session.tcpOnly || session.pairSecret || session.recoverFrom ||
        payload.remembered !== true || !rememberedPermissions(from, granted) ||
        granted.some((scope) => scope !== 'view' && scope !== 'input'))) return;
    if (isFileOnly(granted) !== session.fileOnly || isTcpOnly(granted) !== session.tcpOnly ||
        ((session.fileOnly || session.tcpOnly) && (payload.remembered !== true || payload.proof !== undefined))) return;
    if (!session.answerFingerprint && session.recoverFrom &&
        (performance.now() >= session.recoveryExpires || payload.recoverFrom !== session.recoverFrom ||
         payload.sessionReconnect !== true || payload.remembered !== true || !samePermissions(granted, session.requested))) {
      closeSession('被控电脑未确认原有的连接授权，请手动重新连接。', true);
      return;
    }
    if (granted.some((permission) => !session.requested.includes(permission))) return;
    const cursorOverlay = payload.cursorOverlay === true;
    if ((cursorOverlay && (!session.cursorOffer || !granted.includes('view') || payload.androidScreenShare === true)) ||
        (payload.restart === true && cursorOverlay !== Boolean(session.cursorOverlay))) return;
    const androidPlaybackAudio = payload.androidPlaybackAudio === true && session.audioMode !== 'silent' &&
      granted.length === 1 && granted[0] === 'view';
    if (payload.restart === true && androidPlaybackAudio !== Boolean(session.androidPlaybackAudio)) return;
    if (session.answerFingerprint && session.permission.join(',') !== granted.join(',')) return;
    const initialQualityApplied = payload.restart !== true && payload.remembered === true &&
      payload.proof === undefined && granted.includes('view') && payload.androidScreenShare !== true
      ? confirmedStartupQuality(session.initialQuality, payload.initialQualityApplied) : undefined;
    session.permission = granted;
    session.authenticated = true;
    session.answerFingerprint = receivedFingerprint;
    startClipboardWatcher(session);
    for (const candidate of session.localCandidates.splice(0)) forward(session, 'candidate', { candidate });
    if (payload.restart === true) {
      session.restartPending = false;
      session.lastRestartTime = payload.issuedAt;
    } else {
      session.directRestart = payload.directRestart === true;
      session.relayFallback = session.wantsRelayFallback && session.directRestart && payload.relayFallback === true;
      session.repeatDirectRestart = session.directRestart && payload.repeatDirectRestart === true;
      session.separateAudioApplied = separateAudio;
      session.cursorOverlay = cursorOverlay;
      session.androidPlaybackAudio = androidPlaybackAudio;
      session.windowsBoot = windowsBoot;
      if (granted.includes('view') && payload.androidScreenShare !== true) {
        session.maxCustomBitrateKbps = customBitrateCapability(payload.maxCustomBitrateKbps);
        session.qualityPresets = payload.qualityPresets === true;
      }
      const remembered = payload.remembered === true;
      if (!windowsBoot && !session.fileOnly && !session.tcpOnly && !session.quickView && !clientLocked() && !clientLockPrompt) {
        let authorizedPermissions = granted;
        if (remembered && payload.authorizedPermissions !== undefined) {
          const authorized = sessionPermissions(payload.authorizedPermissions);
          if (granted.every((permission) => authorized.includes(permission))) authorizedPermissions = authorized;
        }
        profile.trustedHosts[from] = {
          ...profile.trustedHosts[from],
          remembered, permissions: granted, authorizedPermissions,
          audioMode: session.recoverFrom ? savedAudioMode(from) : session.audioMode
        };
        if (!remembered || !authorizedPermissions.includes('input')) delete profile.trustedHosts[from].windowsPassword;
        persistProfile();
        publishLocalDevices();
        requestDevicePresence();
      }
      session.reconnectable = remembered && payload.sessionReconnect === true;
      session.pairSecret = undefined;
    }
    const { sdp } = partitionDescription(payload.sdp, false, !session.usingRelay, session.usingRelay);
    announce('answer', { id: session.id, sdp, permissions: granted, relayFallback: session.relayFallback,
      restart: payload.restart === true, directRestart: session.directRestart,
      repeatDirectRestart: session.repeatDirectRestart, separateAudio, androidPlaybackAudio,
      cursorOverlay: session.cursorOverlay,
      maxCustomBitrateKbps: session.maxCustomBitrateKbps,
      qualityPresets: session.qualityPresets === true,
      initialQualityApplied,
      motionInput: granted.includes('input') && Array.isArray(payload.inputFeatures) &&
        payload.inputFeatures.slice(0, 16).includes('motion-v1') });
  }
}

function scheduleReconnect() {
  clearTimeout(reconnect);
  if (profile.name && !stopping) reconnect = setTimeout(connect, 3500);
}

function signalProxyPreference() {
  return readProxy(profile.signalProxy) || { mode: 'direct' };
}

async function signalingRoute(preference, origin) {
  if (preference.mode !== 'direct' && !origin.startsWith('https://')) throw Error('代理模式需要 HTTPS 信令服务。');
  return resolveSignalProxy(preference, origin, async (destination) => {
    let timer;
    try {
      return await Promise.race([
        win.webContents.session.resolveProxy(destination),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Error('系统代理检测超时。')), 4000); })
      ]);
    } finally { clearTimeout(timer); }
  });
}

async function connect() {
  stopDesktopStandby();
  if (!profile.name || stopping) return;
  clearDeviceLogins();
  const revision = ++signalConnectRevision;
  clearTimeout(reconnect);
  if (ws) {
    const previous = ws;
    ws = undefined;
    previous.close();
  }
  ready = false;
  finishCliDeviceQuery(null);

  const origin = profile.origin;
  let route;
  try { route = await signalingRoute(signalProxyPreference(), origin); }
  catch {
    if (revision !== signalConnectRevision || stopping) return;
    announce('offline');
    announce('notice', { message: '无法取得信令代理路由，请检查网络代理设置。' });
    scheduleReconnect();
    return;
  }
  if (revision !== signalConnectRevision || stopping) { route.agent?.destroy(); return; }
  const endpoint = new URL('/v1/ws', origin);
  endpoint.protocol = endpoint.protocol === 'https:' ? 'wss:' : 'ws:';
  const connection = new WebSocket(endpoint, {
    ...(route.agent ? { agent: route.agent } : requestOptions(origin)),
    followRedirects: false,
    maxPayload: 300000,
    handshakeTimeout: 6500,
    perMessageDeflate: false
  });
  ws = connection;
  let authSentAt;
  const authDeadline = setTimeout(() => connection.close(), 9000);
  connection.on('message', async (data, binary) => {
    if (ws !== connection || binary) return;
    try {
      const packet = JSON.parse(data.toString('utf8'));
      if (packet.type === 'challenge' && authSentAt === undefined && typeof packet.nonce === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(packet.nonce)) {
        authSentAt = performance.now();
        send({ type: 'auth', id: profile.id, signature: signBytes(Buffer.from('uu-auth-v1\n' + packet.nonce)) });
        // WebSocket ordering keeps this query behind authentication without another round trip.
        requestDevicePresence();
      } else if (packet.type === 'ready' && authSentAt !== undefined && !ready) {
        signalingRttMs = performance.now() - authSentAt;
        clearTimeout(authDeadline);
        ready = true;
        refreshDesktopStandby();
        announce('online');
        onlineDeviceIds = new Set();
      } else if (ready && packet.type === 'devices' && Array.isArray(packet.devices)) {
        const known = new Set(localDevices().map(({ id }) => id));
        onlineDeviceIds = new Set(packet.devices.filter((entry) => entry?.online === true && known.has(entry.id))
          .map(({ id }) => id));
        const devices = localDevices();
        finishCliDeviceQuery(devices);
        announce('devices', { devices });
        if (hostRecovery && !devices.some((device) => device.id === hostRecovery.peer)) hostRecovery = undefined;
        recoverController(devices);
      } else if (ready && packet.type === 'message') {
        await receiveSignal(packet.from, packet.message);
      } else if (ready && packet.type === 'ice') {
        if (active?.id === packet.session && active.finishTurnRequest) {
          active.finishTurnRequest(readTurnIceServer(packet.iceServers));
        }
      } else if (ready && packet.type === 'session-ended' && typeof packet.session === 'string') {
        handleServerSessionEnd(packet.session, packet.reason);
      } else if (packet.type === 'error') {
        if (deviceLogins.has(packet.session)) return endDeviceLogin(packet.session, false);
        if (typeof packet.session === 'string' && activeFileSession && packet.session === activeFileSession.id) {
          if (activeFileSession.role === 'controller' && !activeFileSession.authenticated && packet.code === 'offline') {
            closeFileSession('对端设备已离线。');
          }
          return;
        }
        if (typeof packet.session === 'string' && packet.session !== active?.id) return;
        if (packet.session === active?.id && active?.finishTurnRequest) {
          active.finishTurnRequest(null);
          return;
        }
        if (active?.recoverFrom && !active.established && packet.session === active.id && ['offline', 'unknown-session'].includes(packet.code)) {
          closeSession('自动重连未建立，请重新连接设备。');
          return;
        }
        if (active?.role === 'controller' && !active.authenticated && packet.session === active.id && packet.code === 'offline') {
          closeSession('被控电脑已离线。');
          return;
        }
        announce('notice', { message: typeof packet.message === 'string' ? packet.message.slice(0, 180) : '服务器拒绝了本次请求。' });
      }
    } catch {
      // Peer payloads and unrecognized signal packets are untrusted.
    }
  });
  connection.on('error', () => {});
  connection.on('close', (code) => {
    clearTimeout(authDeadline);
    route.agent?.destroy();
    if (connection !== ws) return;
    ws = undefined;
    ready = false;
    clearDeviceLogins();
    stopDesktopStandby();
    finishCliDeviceQuery(null);
    const message = '信令服务离线，已关闭远程控制。';
    if (recoverableSocketCodes.has(code)) closeAfterSignalingLoss(message, true);
    else {
      closeSession(message);
      closeFileSession(message);
    }
    announce('offline');
    scheduleReconnect();
  });
}

function readTurnIceServer(servers) {
  if (!Array.isArray(servers) || servers.length > 4) return null;
  const turnUrl = /^(?:turn:(?:[a-z0-9.-]+|\[[a-f0-9:]+\]):3478\?transport=udp|turns:(?:[a-z0-9.-]+|\[[a-f0-9:]+\]):5349\?transport=tcp)$/i;
  const server = servers.find((entry) => entry && Array.isArray(entry.urls) &&
    entry.urls.length >= 1 && entry.urls.length <= 2 &&
    entry.urls.every((url) => typeof url === 'string' && url.length < 320 && turnUrl.test(url)) &&
    typeof entry.username === 'string' && entry.username.length > 0 && entry.username.length <= 160 &&
    typeof entry.credential === 'string' && /^[A-Za-z0-9+/]{27}=$/.test(entry.credential));
  return server ? { urls: server.urls, username: server.username, credential: server.credential } : null;
}

function requestTurnIce(session) {
  if (!ready || !session || session !== active || !session.relayFallback || session.finishTurnRequest ||
      session.relayIceIssued || (session.role === 'controller' ? !session.authenticated : !session.authorized || !session.usingRelay)) {
    return null;
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => session.finishTurnRequest?.(null), 5000);
    session.finishTurnRequest = (iceServer) => {
      clearTimeout(timer);
      session.finishTurnRequest = undefined;
      session.relayIceIssued = Boolean(iceServer && session === active && ready);
      if (session.relayIceIssued) session.relayServer = iceServer;
      resolve(session.relayIceIssued ? iceServer : null);
    };
    if (!send({ type: 'turn', peer: session.peer, session: session.id })) session.finishTurnRequest(null);
  });
}

function handle(channel, operation) {
  ipcMain.handle(channel, (event, value) => {
    if (!sameMainFrame(event)) throw Error('不允许的客户端。');
    return operation(value);
  });
}

function handleSetting(channel, operation) {
  handle(channel, (value) => {
    requireUnlockedSettings();
    return operation(value);
  });
}

function leaveSessionMini(session = active, displayRemoved = false) {
  if (!miniWindow || miniWindow.session !== session) return;
  const { saved } = miniWindow;
  miniWindow = undefined;
  if (win && !win.isDestroyed()) {
    try {
      const area = displayRemoved ? screen.getDisplayMatching(saved.bounds).workArea : undefined;
      restoreMiniWindow(win, saved, area);
    } catch { /* Session teardown must continue if the native window has already been invalidated. */ }
  }
  announce('session-mini-exited', { id: session.id });
}

function setSessionMiniRoute({ id, verified, sequence, generation } = {}) {
  const session = active;
  if (!ready || session?.id !== id || session?.role !== 'controller' || !session.authenticated || session.fileOnly ||
      !session.permission.includes('view') || typeof verified !== 'boolean' || !Number.isSafeInteger(sequence) ||
      sequence <= (session.miniRouteSequence || 0) || generation !== (session.miniRouteGeneration || 0)) return false;
  session.miniRouteSequence = sequence;
  session.miniRouteVerified = verified && !session.restartPending;
  if (!session.miniRouteVerified) leaveSessionMini(session);
  return session.miniRouteVerified === verified;
}

function setSessionMini({ id, enabled, opacity } = {}) {
  const session = active;
  if (session?.id !== id || session?.role !== 'controller' || typeof enabled !== 'boolean') return false;
  if (!enabled) {
    leaveSessionMini(session);
    return true;
  }
  if (!ready || !session.authenticated || session.fileOnly || !session.permission.includes('view') ||
      session.miniRouteVerified !== true || session.restartPending ||
      !win || win.isDestroyed() || !validMiniOpacity(opacity)) return false;
  if (miniWindow?.session === session) return true;
  const saved = enterMiniWindow(win, screen.getDisplayMatching(win.getBounds()).workArea, opacity);
  if (!saved) return false;
  miniWindow = { session, saved };
  return true;
}

function setSessionMiniOpacity({ id, opacity } = {}) {
  if (!miniWindow || active?.id !== id || miniWindow.session !== active || !win || win.isDestroyed() ||
      !validMiniOpacity(opacity)) return false;
  win.setOpacity(opacity / 100);
  return true;
}

function preferredDisplay() {
  const targetId = active?.role === 'host' && active.screen ? active.screen : selectedDisplay;
  const candidate = findDisplay(targetId);
  if (!candidate) throw Error('选定显示器已断开。');
  return candidate;
}

function physicalDisplayBounds(display = preferredDisplay()) {
  const bounds = screen.dipToScreenRect(null, display.bounds);
  const scale = display.scaleFactor || 1;
  const width = Math.max(1, Math.min(bounds.width, Math.floor(display.size.width * scale + 0.25)));
  const height = Math.max(1, Math.min(bounds.height, Math.floor(display.size.height * scale + 0.25)));
  return [bounds.x, bounds.y, width, height];
}

function physicalPosition(x, y, display) {
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 1 || y > 1) throw Error('指针坐标无效。');
  const [left, top, width, height] = physicalDisplayBounds(display);
  return [left + Math.trunc(x * (width - 1)), top + Math.trunc(y * (height - 1))];
}

function inputCommand(value, display) {
  const type = value.type;
  if (type === 'move') return ['move', ...physicalPosition(value.x, value.y, display)].join('|');
  if (!display && (type === 'relmove' || type === 'trackmove') && Number.isFinite(value.dx) && Number.isFinite(value.dy)) {
    const clamp = (n) => Math.max(-2000, Math.min(2000, Math.round(n)));
    const cells = [type, clamp(value.dx), clamp(value.dy)];
    if (type === 'trackmove') cells.push(...physicalDisplayBounds());
    return cells.join('|');
  }
  if (!display && type === 'relbutton' && [0, 1, 2].includes(value.button) && typeof value.down === 'boolean') {
    return ['relbutton', value.button, Number(value.down)].join('|');
  }
  if (type === 'button' && [0, 1, 2].includes(value.button) && typeof value.down === 'boolean') {
    return ['button', value.button, Number(value.down), ...physicalPosition(value.x, value.y, display)].join('|');
  }
  if (type === 'wheel' && Number.isFinite(value.deltaX) && Number.isFinite(value.deltaY)) {
    const limit = (number) => Math.max(-480, Math.min(480, Math.round(number)));
    const delta = [limit(value.deltaX), limit(-value.deltaY)];
    return (display ? ['wheel-at', ...delta, ...physicalPosition(value.x, value.y, display)] : ['wheel', ...delta]).join('|');
  }
  if (type === 'key' && typeof value.down === 'boolean' && typeof value.code === 'string' && /^[A-Za-z0-9]{2,32}$/.test(value.code)) {
    return ['key', value.code, Number(value.down)].join('|');
  }
  if (type === 'chord' && Array.isArray(value.keys) && value.keys.length >= 1 && value.keys.length <= 4 &&
      value.keys.every((code) => typeof code === 'string' && /^[A-Za-z0-9]{2,32}$/.test(code))) {
    return ['chord', ...value.keys].join('|');
  }
  if (type === 'text' && typeof value.text === 'string' && value.text.length <= 1000) {
    return 'text|' + Buffer.from(value.text).toString('base64');
  }
  if (type === 'touch' && Array.isArray(value.contacts) && value.contacts.length >= 1 && value.contacts.length <= 10) {
    const phaseMap = { down: 'd', move: 'm', up: 'u', cancel: 'c' };
    const seen = new Set();
    const parts = [];
    for (const contact of value.contacts) {
      if (!contact || !Number.isInteger(contact.id) || contact.id < 0 || contact.id > 9 || seen.has(contact.id)) return null;
      const shortPhase = phaseMap[contact.phase];
      if (!shortPhase) return null;
      seen.add(contact.id);
      const [px, py] = physicalPosition(contact.x, contact.y, display);
      parts.push(`${contact.id}:${shortPhase}:${px}:${py}`);
    }
    return 'touch|' + parts.join(';');
  }
  if (type === 'release') return 'release';
  return null;
}

function localInputSuspended() {
  return Boolean(clientLockPrompt) || protectedDialogActive || clipboardImages.prompting() || displayModeOwner?.changing === true;
}

function canHostInput(id, allowSecureAttention = false) {
  const secureAttention = allowSecureAttention && windowsSessionLocked && active?.secureDesktop === true &&
    profile.trustedControllers[active.peer]?.permissions?.includes('input') === true;
  return active?.id === id && active?.role === 'host' && active.authorized && allowHosting && (!hostingPaused || secureAttention) &&
    active.permission.includes('input') && !active.viewOnlyOverride && ready && !localInputSuspended();
}

function revokePreviewInput(session, discardCapture = false, notify = true, targetDisplay = null) {
  if (!session) return;
  if (targetDisplay !== null) {
    if (discardCapture) {
      session.previewCaptures?.delete(targetDisplay);
      if (session.previewCapture?.display === targetDisplay) {
        session.previewCapture = session.previewCaptures?.values().next().value;
      }
      if (session.previewCaptureGrant?.display === targetDisplay) session.previewCaptureGrant = undefined;
      if (session.captureRequest?.preview && session.captureRequest.display === targetDisplay) session.captureRequest = undefined;
    }
    const binding = session.previewInputs?.get(targetDisplay) ??
      (session.previewInput?.display === targetDisplay ? session.previewInput : undefined);
    if (!binding) return;
    session.previewInputs?.delete(targetDisplay);
    if (session.previewInput === binding) {
      session.previewInput = session.previewInputs?.values().next().value;
    }
    if (session.inputOwner === binding) {
      session.inputOwner = undefined;
      if (inputHelper?.stdin.writable) writeInputCommands(['release']);
    }
    if (notify) announce('preview-input-revoked', { id: session.id, display: binding.display, token: binding.token });
    return;
  }
  if (discardCapture) {
    session.previewCaptures?.clear();
    session.previewCapture = undefined;
    session.previewCaptureGrant = undefined;
    if (session.captureRequest?.preview) session.captureRequest = undefined;
  }
  const bindings = [];
  if (session.previewInputs?.size) {
    for (const entry of session.previewInputs.values()) bindings.push(entry);
    session.previewInputs.clear();
  }
  if (session.previewInput && !bindings.includes(session.previewInput)) bindings.push(session.previewInput);
  session.previewInput = undefined;
  for (const binding of bindings) {
    if (session.inputOwner === binding) {
      session.inputOwner = undefined;
      if (inputHelper?.stdin.writable) writeInputCommands(['release']);
    }
    if (notify) announce('preview-input-revoked', { id: session.id, display: binding.display, token: binding.token });
  }
}

function confirmPreviewCapture({ id, display, generation } = {}) {
  const session = active;
  const grant = session?.previewCaptureGrant;
  if (!canShareScreen(session) || session.id !== id || privacyScreen || session.restartPending || display === session.screen ||
      generation !== (session.appRouteGeneration || 0) || !grant?.started || grant.generation !== generation ||
      grant.display !== display || grant.expires <= performance.now() || !findDisplay(display)) return false;
  session.previewCaptures ??= new Map();
  if (!session.previewCaptures.has(display) && session.previewCaptures.size >= 4) return false;
  session.previewCaptureGrant = undefined;
  session.previewCaptures.set(display, grant);
  session.previewCapture = grant;
  return true;
}

function setPreviewInput({ id, display, token, generation } = {}) {
  const session = active;
  if (session?.id !== id || session?.role !== 'host' || !session.authorized ||
      generation !== (session.appRouteGeneration || 0)) return false;
  if (display === '') {
    if (token !== undefined) {
      const existing = [...(session.previewInputs?.values() || [])].find((entry) => entry.token === token) ??
        (session.previewInput?.token === token ? session.previewInput : undefined);
      if (!existing) return false;
      revokePreviewInput(session, false, false, existing.display);
      return true;
    }
    revokePreviewInput(session, false, false);
    return true;
  }
  const capture = session.previewCaptures?.get(display) ??
    (session.previewCapture?.display === display ? session.previewCapture : undefined);
  if (!canHostInput(id) || session.directRestart !== true || session.restartPending || privacyScreen ||
      session.switchCapture?.expires > performance.now() ||
      typeof token !== 'string' || !previewInputToken.test(token) || display === session.screen ||
      session.previewCaptureGrant?.expires > performance.now() ||
      !capture?.started || capture.display !== display || !findDisplay(display)) return false;
  const currentBinding = session.previewInputs?.get(display) ??
    (session.previewInput?.display === display ? session.previewInput : undefined);
  if (currentBinding?.token === token) return currentBinding.display === display;
  session.previewInputTokens ??= new Set();
  if (session.previewInputTokens.has(token) || session.previewInputTokens.size >= 2048) return false;
  revokePreviewInput(session, false, false, display);
  session.previewInputTokens.add(token);
  const binding = { display, token, generation };
  session.previewInputs ??= new Map();
  session.previewInputs.set(display, binding);
  session.previewInput = binding;
  return true;
}

function previewInput({ id, display, token, event } = {}) {
  if (!canHostInput(id) || !event || typeof event !== 'object' || privacyScreen || active.restartPending ||
      active.switchCapture?.expires > performance.now() || active.previewCaptureGrant?.expires > performance.now()) return false;
  const binding = active.previewInputs?.get(display) ??
    (active.previewInput?.display === display ? active.previewInput : undefined);
  const capture = active.previewCaptures?.get(display) ??
    (active.previewCapture?.display === display ? active.previewCapture : undefined);
  if (!binding || binding.token !== token || binding.display !== display || display === active.screen ||
      binding.generation !== (active.appRouteGeneration || 0) || capture?.display !== display) return false;
  const monitor = findDisplay(display);
  if (!monitor) {
    revokePreviewInput(active, true, true, display);
    return false;
  }
  let command;
  try { command = inputCommand(event, monitor); } catch { return false; }
  return Boolean(command && writeScopedInput(active, binding, [command]));
}

function inputHelperPath() {
  const source = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', 'build');
  return path.join(source, 'RemoteInput.exe');
}

function saveHostApps(entries) {
  const value = { ...profile, hostApplications: entries };
  persistProfile(value);
  profile = value;
  announce('host-apps-changed');
  return publicApplications(entries);
}

async function addHostApp() {
  if (active) throw Error('请先结束当前远程连接，再添加可启动应用。');
  const owner = win;
  const revision = clientLockRevision;
  return showLocalFilePicker((signal) => chooseHostApp(owner, signal, revision));
}

async function chooseHostApp(owner, signal, revision) {
  if (owner.isDestroyed()) return null;
  const selection = await dialog.showOpenDialog(owner, {
    title: '选择可远程启动的 Windows 应用', properties: ['openFile', 'dontAddToRecent'],
    filters: [{ name: 'Windows 可执行文件', extensions: ['exe'] }]
  });
  if (selection.canceled || signal.aborted || active || owner.isDestroyed()) return null;
  requireUnlockedSettings(revision);
  const filename = selection.filePaths[0];
  if (selection.filePaths.length !== 1 || !isExecutablePath(filename)) throw Error('请选择本机磁盘上的 .exe 应用程序。');
  const pathKey = filename.toLowerCase();
  const remainingApps = () => hostApplications(profile.hostApplications).filter((entry) => entry.filename.toLowerCase() !== pathKey);
  if (remainingApps().length >= HOST_APPS_LIMIT) throw Error('最多可添加 16 个应用，请先移除一个。');
  const confirmationSignal = AbortSignal.any([signal, AbortSignal.timeout(40_000)]);
  const consent = await dialog.showMessageBox(owner, {
    type: 'question', title: '允许远程启动应用', message: `允许有操控权限的配对设备启动「${appLabel(filename)}」？`,
    detail: filename.replace(/[\p{Cf}]/gu, '') + '\n应用更新或替换后，需要在本机重新添加。',
    buttons: ['取消', '允许启动'], defaultId: 0, cancelId: 0, noLink: true,
    signal: confirmationSignal
  });
  if (consent.response !== 1 || confirmationSignal.aborted || active || owner.isDestroyed()) return null;
  requireUnlockedSettings(revision);
  const checked = await prepareApplication(inputHelperPath(), filename, null, signal);
  if (signal.aborted || active || owner.isDestroyed()) return null;
  requireUnlockedSettings(revision);
  if (!checked) throw Error('无法验证应用程序，请选择本机磁盘上的普通 .exe 文件。');
  return saveHostApps([...remainingApps(), newHostApplication(filename, checked.sha256)]);
}

function removeHostApp(id) {
  const entries = hostApplications(profile.hostApplications);
  const index = isHostAppId(id) ? entries.findIndex((entry) => entry.id === id) : -1;
  if (index < 0) return publicApplications(entries);
  if (active?.appLaunch?.id === id) active.appLaunch.controller.abort();
  entries.splice(index, 1);
  return saveHostApps(entries);
}

function clearSessionAppsRoute(session) {
  session.appRouteVerified = false;
  session.appLaunch?.controller.abort();
}

function setSessionAppsRoute(value) {
  const { id, verified, sequence, generation } = value || {};
  const session = active;
  if (!session || session.id !== id || session.role !== 'host' || !session.authorized ||
      !session.permission.includes('input') || typeof verified !== 'boolean' || !Number.isSafeInteger(sequence) ||
      sequence <= (session.appRouteSequence || 0) || generation !== (session.appRouteGeneration || 0)) return false;
  session.appRouteSequence = sequence;
  if (!verified) {
    clearSessionAppsRoute(session);
    return true;
  }
  if (!canShareScreen(session) || session.viewOnlyOverride || session.directRestart !== true || session.restartPending) return false;
  session.appRouteVerified = true;
  return true;
}

function canUseSessionApps(id) {
  return !clientLockPrompt && canShareScreen() && active.id === id && active.permission.includes('input') && !active.viewOnlyOverride &&
    active.appRouteVerified === true && !active.restartPending &&
    profile.trustedControllers[active.peer]?.permissions?.includes('input');
}

async function setDisplayModesEnabled(enabled) {
  const revision = clientLockRevision;
  if (typeof enabled !== 'boolean') return profile.displayModesEnabled === true;
  if (enabled === (profile.displayModesEnabled === true)) return enabled;
  if (enabled) {
    if (active || displayModeConsentActive) throw Error('请先结束当前远程连接，再允许调整屏幕分辨率。');
    displayModeConsentActive = true;
    const signal = AbortSignal.timeout(40_000);
    try {
      const approved = await showProtectedDialog(async () => {
        const result = await dialog.showMessageBox(win, {
          type: 'question', title: '允许远程调整屏幕分辨率',
          message: '允许有操控权限的已信任设备临时调整共享屏幕的实际分辨率？',
          detail: '调整期间本机显示也会改变。连接结束后会尝试恢复原始分辨率。',
          buttons: ['取消', '允许调整'], defaultId: 0, cancelId: 0, noLink: true, signal
        });
        return result.response === 1 && !signal.aborted;
      }, signal);
      if (!approved || active) return false;
    } finally {
      displayModeConsentActive = false;
    }
  }
  requireUnlockedSettings(revision);
  const value = { ...profile, displayModesEnabled: enabled };
  persistProfile(value);
  profile = value;
  if (!enabled && active && displayModeOwner?.session === active) {
    if (displayModeOwner.catalog?.original || displayModeOwner.committing) {
      closeSession('本机已关闭远程分辨率调整，正在恢复原始分辨率。', true);
    } else releaseScreenMode(active);
  }
  announce('display-mode-preference', { enabled });
  return enabled;
}

function modeGeometry(display) {
  const bounds = screen.dipToScreenRect(null, display.bounds);
  return { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height,
    rotation: display.rotation, scaleFactor: display.scaleFactor };
}

function sameSize(a, b) {
  return a && b && a.width === b.width && a.height === b.height;
}

function sameModeMonitor(a, b) {
  return a.x === b.x && a.y === b.y && a.rotation === b.rotation && a.scaleFactor === b.scaleFactor;
}

function lockAfterDisconnect() {
  if (stopping || hostingPaused) return;
  finishClientLockPrompt(clientLockPrompt);
  void Promise.resolve().then(() => executePowerAction('lock')).catch(() => {});
}

function lockAfterDisplayRestore(restoring) {
  displayModeLockPending = true;
  const lock = () => {
    if (!displayModeLockPending) return;
    displayModeLockPending = false;
    lockAfterDisconnect();
  };
  const deadline = setTimeout(lock, 5000);
  void restoring.then(() => { clearTimeout(deadline); lock(); });
}

function releaseScreenMode(session) {
  const owner = displayModeOwner;
  if (!owner || owner.session !== session) return;
  if (owner.releasing) return owner.guardian?.closed;
  owner.releasing = true;
  const original = owner.catalog?.original || owner.transition?.rollback;
  if (original) {
    owner.transition = { sizes: [original, ...(owner.transition?.sizes || [])], expires: performance.now() + 5000 };
  }
  owner.guardian?.stop();
  return owner.guardian?.closed;
}

function acceptModeMetrics(session, display, changedMetrics) {
  const owner = displayModeOwner;
  const transition = owner?.transition;
  if (!owner || owner.session !== session || !transition || transition.expires <= performance.now() ||
      !Array.isArray(changedMetrics) || !changedMetrics.length ||
      changedMetrics.some((metric) => metric !== 'bounds' && metric !== 'workArea')) return false;
  const geometry = modeGeometry(display);
  if (!sameModeMonitor(owner.geometry, geometry) || !transition.sizes.some((size) => sameSize(size, geometry))) return false;
  transition.seen = true;
  return true;
}

function preventModeMonitorSwitch(session, display) {
  const owner = displayModeOwner;
  if (!owner || owner.session !== session || owner.display !== session.screen || display === session.screen) return;
  if (owner.busy || owner.releasing || owner.catalog?.original) {
    throw Error('请先恢复主屏原始分辨率，再切换显示器。');
  }
}

async function sessionScreenModes(id, request = null) {
  if (privacyScreen || !canUseSessionApps(id) || profile.displayModesEnabled !== true) return null;
  const session = active;
  const displayId = session.screen;
  if (!/^-?\d{1,16}$/.test(displayId) || (request && (request.display !== displayId || localInputSuspended()))) return null;
  const display = findDisplay(displayId);
  if (!display) return null;
  const geometry = modeGeometry(display);
  const owner = displayModeOwner ||= { session, display: displayId, geometry };
  if (owner.session !== session || owner.display !== displayId || owner.releasing || owner.busy ||
      !sameModeMonitor(owner.geometry, geometry)) return null;
  const sequence = session.appRouteSequence;
  const eligible = () => active === session && !owner.releasing && session.appRouteSequence === sequence &&
    session.screen === displayId && canUseSessionApps(id) && profile.displayModesEnabled === true;
  owner.busy = true;
  try {
    if (!owner.guardian) {
      owner.guardian = await openDisplayModeGuardian(inputHelperPath(), geometry);
      if (!owner.guardian) return null;
      void owner.guardian.closed.then(() => {
        if (displayModeOwner === owner) displayModeOwner = undefined;
        if (!owner.releasing && (owner.catalog?.original || owner.committing) && active === session) {
          closeSession('显示分辨率保护已退出，已结束共享。', true);
        }
      });
      if (owner.releasing) owner.guardian.stop();
    }
    if (!eligible()) return null;
    const catalog = screenModeCatalog(await owner.guardian.catalog());
    if (!catalog) {
      if (owner.catalog?.original && active === session) {
        closeSession('无法继续验证当前显示分辨率，已结束共享。', true);
      } else releaseScreenMode(session);
      return null;
    }
    owner.catalog = catalog;
    if (!eligible()) return null;
    if (!request || sameSize(catalog.current, request)) return { display: displayId, ...catalog };
    if (!sameSize(catalog.current, geometry) || !catalog.modes.some((mode) => sameSize(mode, request)) ||
        localInputSuspended()) return null;
    owner.changing = true;
    if (!await drainInputForConsent(AbortSignal.timeout(1500)) || !eligible()) return null;
    if (!await owner.guardian.prepare(request.width, request.height) || !eligible()) return null;
    if (protectedDialogActive || clipboardImages.prompting()) return null;
    const monitor = findDisplay(displayId);
    const measured = monitor && modeGeometry(monitor);
    if (!measured || !sameModeMonitor(owner.geometry, measured) || !sameSize(catalog.current, measured)) return null;
    const transition = { sizes: [{ width: request.width, height: request.height }],
      rollback: catalog.original || catalog.current, expires: performance.now() + 6500 };
    owner.transition = transition;
    owner.committing = true;
    const reply = await owner.guardian.commit();
    const applied = screenModeCatalog(reply);
    owner.committing = false;
    if (!applied || !sameSize(applied.current, request)) {
      if ((transition.seen || reply !== null) && active === session && !owner.releasing) {
        closeSession('分辨率切换未通过验证，已结束共享。', true);
      } else if (owner.transition === transition) owner.transition = undefined;
      return null;
    }
    owner.catalog = applied;
    if (!eligible()) {
      if (active === session && !owner.releasing) closeSession('分辨率切换期间直连状态改变，已结束共享。', true);
      return null;
    }
    announce('display-change');
    return { display: displayId, ...applied };
  } finally {
    owner.committing = false;
    owner.changing = false;
    owner.busy = false;
    if (!owner.guardian && displayModeOwner === owner) displayModeOwner = undefined;
  }
}

async function launchSessionApp(value) {
  const { id, appId } = value || {};
  if (!canUseSessionApps(id) || localInputSuspended() || !isHostAppId(appId)) return false;
  const session = active;
  const now = performance.now();
  if (session.appLaunch || (session.nextAppLaunchAt || 0) > now) return false;
  const entry = hostApplications(profile.hostApplications).find((app) => app.id === appId);
  if (!entry) return false;
  const controller = new AbortController();
  session.appLaunch = { id: appId, controller };
  session.nextAppLaunchAt = now + 1000;
  try {
    const result = await prepareApplication(inputHelperPath(), entry.filename, (sha256) =>
      session === active && canUseSessionApps(id) && !localInputSuspended() && sha256 === entry.sha256 &&
      hostApplications(profile.hostApplications).includes(entry), controller.signal);
    return result?.launched === true;
  } finally {
    session.appLaunch = undefined;
  }
}

function trackInputDrain(closed) {
  const previousDrain = inputDrain;
  const drain = previousDrain ? Promise.all([previousDrain, closed]).then((results) => results.every(Boolean)) : closed;
  inputDrain = drain;
  void drain.then(() => { if (inputDrain === drain) inputDrain = undefined; });
}

function attachInputHelper(helper) {
  inputHelper = helper;
  trackInputDrain(new Promise((resolve) => helper.once('close', () => resolve(true))));
  const forget = () => {
    if (inputHelper !== helper) return;
    inputHelper = undefined;
    if (helper.adminMouse) updateTrayMenu();
  };
  helper.on('error', () => {
    forget();
    announce('notice', { message: '无法启动 Windows 输入助手。' });
  });
  helper.on('exit', forget);
  helper.stdin.on('error', forget);
}

function startInputHelper() {
  if (defaultAdminMouse(active)) {
    inputHelper = startupAdminMouse;
    return;
  }
  attachInputHelper(spawn(inputHelperPath(), [], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true }));
}

function adminMouseSession(session) {
  return Boolean(session && session === active && session.role === 'host' && session.established && session.authorized &&
    ready && allowHosting && !hostingPaused && !windowsSessionLocked && !session.fileOnly && !session.tcpOnly && !session.secureDesktop &&
    !session.viewOnlyOverride && !session.restartPending && !session.virtualTopologyChanging && !clientLocked() &&
    session.permission.includes('input') && profile.trustedControllers[session.peer]?.permissions?.includes('input'));
}

function defaultAdminMouse(session) {
  return Boolean(startupAdminMouse?.stdin.writable && adminMouseSession(session) && !session.startupAdminMouseRevoked);
}

function watchAdminMouse(helper) {
  const replies = createInterface({ input: helper.stdout, crlfDelay: Infinity });
  replies.on('line', (line) => {
    if (line === 'drained') helper.finishDrain?.(true);
    if (line === 'mouse-failed' && inputHelper === helper && adminMouseSession(active) &&
        performance.now() - (active.lastMouseFailure ?? -Infinity) >= 5000) {
      active.lastMouseFailure = performance.now();
      announce('notice', { message: 'Windows 未接受管理员鼠标输入。请检查当前桌面及目标应用的输入限制。' });
    }
  });
  helper.once('close', () => {
    replies.close();
    helper.finishDrain?.(false);
    if (inputHelper === helper) inputHelper = undefined;
    if (startupAdminMouse !== helper) return;
    startupAdminMouse = undefined;
    updateTrayMenu();
  });
}

function drainStartupAdminMouse(helper) {
  const drained = new Promise((resolve) => {
    const timeout = setTimeout(() => {
      helper.finishDrain(false);
      helper.kill();
    }, 1000);
    helper.finishDrain = (released) => {
      clearTimeout(timeout);
      helper.finishDrain = undefined;
      resolve(released);
    };
    helper.stdin.write('drain\n');
  });
  trackInputDrain(drained);
}

function stopStartupAdminMouse() {
  startupAdminMouseConsent?.abort();
  const helper = startupAdminMouse;
  if (!helper) return;
  if (inputHelper === helper) stopInput();
  startupAdminMouse = undefined;
  if (helper.stdin.writable) helper.stdin.end();
  updateTrayMenu();
}

function requestAdminMouseHelper(signal) {
  if (signal.aborted) return Promise.resolve(null);
  const child = spawn(inputHelperPath(), ['--admin-mouse-bridge'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  return new Promise((resolve) => {
    let received = '';
    let settled = false;
    const finish = (helper) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', cancel);
      child.stdout.removeListener('data', data);
      if (!helper) child.kill();
      resolve(helper);
    };
    const cancel = () => finish(null);
    const data = (chunk) => {
      received += chunk.toString('utf8');
      if (received.length > 64) return cancel();
      if (!received.includes('\n')) return;
      if (received.trim() !== 'ready' || signal.aborted) return cancel();
      child.adminMouse = true;
      finish(child);
    };
    child.once('exit', cancel);
    child.on('error', cancel);
    child.stdin.on('error', cancel);
    child.stdout.on('error', cancel);
    child.stdout.on('data', data);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

async function setStartupAdminMouse(enabled) {
  if (clientLocked() || stopping) return updateTrayMenu();
  if (enabled) {
    await authorizeStartupAdminMouse(true);
    return;
  }
  stopStartupAdminMouse();
  const next = { ...profile, adminMouseAtStartup: false };
  try {
    persistProfile(next);
    profile = next;
  } catch {
    announce('notice', { message: '未能保存管理员鼠标启动设置。' });
  }
  updateTrayMenu();
}

async function authorizeStartupAdminMouse(savePreference) {
  if (startupAdminMouse || startupAdminMouseConsent || stopping || windowsSessionLocked) return;
  startupAdminMouseAttempted = true;
  const consent = new AbortController();
  startupAdminMouseConsent = consent;
  updateTrayMenu();
  const signal = AbortSignal.any([consent.signal, AbortSignal.timeout(60_000)]);
  try {
    const enabled = await showProtectedDialog(async () => {
      const helper = await requestAdminMouseHelper(signal);
      if (!helper?.stdin.writable || helper.exitCode !== null || helper.signalCode !== null || signal.aborted ||
          stopping || windowsSessionLocked) {
        helper?.kill();
        return false;
      }
      try {
        if (savePreference) {
          const next = { ...profile, adminMouseAtStartup: true };
          persistProfile(next);
          profile = next;
        }
        startupAdminMouse = helper;
        watchAdminMouse(helper);
        return true;
      } catch (error) {
        helper.kill();
        throw error;
      }
    }, signal);
    if (!enabled && !consent.signal.aborted) announce('notice', { message: '本次启动未授权管理员鼠标。' });
  } catch {
    announce('notice', { message: '管理员鼠标启动授权未生效。' });
  } finally {
    startupAdminMouseConsent = undefined;
    updateTrayMenu();
  }
}

function restoreStartupAdminMouse() {
  if (profile?.adminMouseAtStartup === true && !startupAdminMouseAttempted) void authorizeStartupAdminMouse(false);
}

async function authorizeAdminMouse() {
  const session = active;
  if (!adminMouseSession(session) || session.adminMouseConsent || !canHostInput(session.id)) return;
  const consent = new AbortController();
  session.adminMouseConsent = consent;
  const signal = AbortSignal.any([consent.signal, AbortSignal.timeout(60_000)]);
  try {
    await showProtectedDialog(async () => {
      const result = await dialog.showMessageBox(win, {
        type: 'warning', title: '授权管理员窗口鼠标', message: '允许当前远程设备点击本机管理员窗口？',
        detail: '授权仅用于本次连接。结束连接后自动收回，也可从托盘菜单撤销。',
        buttons: ['取消', '授权鼠标'], defaultId: 0, cancelId: 0, noLink: true, signal
      });
      if (result.response !== 1 || signal.aborted || !adminMouseSession(session)) return;
      const helper = await requestAdminMouseHelper(signal);
      if (!helper?.stdin.writable || signal.aborted || !adminMouseSession(session) || helper.exitCode !== null || helper.signalCode !== null) {
        helper?.kill();
        if (session === active) announce('notice', { message: '管理员窗口鼠标授权未生效。' });
        return;
      }
      attachInputHelper(helper);
      watchAdminMouse(helper);
      updateTrayMenu();
      announce('notice', { message: '已允许当前远程设备点击管理员窗口。' });
    }, signal);
  } catch {
    if (session === active) announce('notice', { message: '管理员窗口鼠标授权未生效。' });
  } finally {
    if (session.adminMouseConsent === consent) session.adminMouseConsent = undefined;
  }
}

function writeInputCommands(commands) {
  if (inputHelper?.adminMouse && !adminMouseSession(active)) stopInput();
  if (inputHelper && !inputHelper.adminMouse && defaultAdminMouse(active)) stopInput();
  if (!inputHelper && inputDrain) return false;
  if (!inputHelper) startInputHelper();
  const batch = commands.join('\n') + '\n';
  if (inputHelper?.stdin.writable && inputHelper.stdin.writableLength + Buffer.byteLength(batch) <= 16384) {
    inputHelper.stdin.write(batch);
    return true;
  }
  closeSession('输入通道拥堵，已结束控制。', true);
  return false;
}

function writeScopedInput(session, owner, commands) {
  // Preserve ordered down/up pairs only during an authorized ordinary -> admin handoff.
  // Revocation, new sessions and unrelated drains must never replay input.
  if (owner === session && inputHelper && !inputHelper.adminMouse && defaultAdminMouse(session)) {
    stopInput();
    if (inputDrain) {
      const upgrade = { session, screen: session.screen, helper: startupAdminMouse, commands: [] };
      pendingMouseUpgrade = upgrade;
      const deadline = performance.now() + 150;
      upgrade.result = inputDrain.then((released) => {
        if (pendingMouseUpgrade !== upgrade) return false;
        pendingMouseUpgrade = undefined;
        if (!released || inputHelper || inputDrain || performance.now() > deadline ||
            session !== active || session.screen !== upgrade.screen || startupAdminMouse !== upgrade.helper ||
            !canHostInput(session.id) || !defaultAdminMouse(session)) return false;
        return writeScopedInput(session, session, upgrade.commands);
      });
    }
  }
  if (pendingMouseUpgrade) {
    const upgrade = pendingMouseUpgrade;
    if (owner !== session || upgrade.session !== session) return false;
    if (upgrade.commands.length + commands.length > 64) {
      pendingMouseUpgrade = undefined;
      return false;
    }
    upgrade.commands.push(...commands);
    return upgrade.result;
  }
  if (owner !== session && !inputHelper && inputDrain) return false;
  if (session.inputOwner && session.inputOwner !== owner) commands.unshift('release');
  if (!writeInputCommands(commands)) return false;
  session.inputOwner = owner;
  return true;
}

function input(value) {
  if (!canHostInput(value?.id) || !value.event || typeof value.event !== 'object') return false;
  if (active.virtualTopologyChanging && value.event.type !== 'release') return false;
  const command = inputCommand(value.event);
  return Boolean(command && writeScopedInput(active, active, [command]));
}

function inputTrackpad(value) {
  if (!canHostInput(value?.id) || active.virtualTopologyChanging || value.display !== active.screen || !Array.isArray(value.moves) ||
      value.moves.length < 1 || value.moves.length > TRACKPAD_HISTORY_MAX || !value.moves.every(isTrackpadDelta)) return false;
  const bounds = physicalDisplayBounds();
  return writeScopedInput(active, active, value.moves.map(([dx, dy]) => ['trackmove', dx, dy, ...bounds].join('|')));
}

function toElectronAccelerator(entry) {
  if (!entry || typeof entry.code !== 'string') return null;
  const parts = [];
  if (entry.modifiers & 1) parts.push('Control');
  if (entry.modifiers & 2) parts.push('Alt');
  if (entry.modifiers & 4) parts.push('Shift');
  if (entry.modifiers & 8) parts.push('Super');
  const key = entry.code.startsWith('Key') ? entry.code.slice(3)
    : entry.code.startsWith('Digit') ? entry.code.slice(5)
    : entry.code.startsWith('Arrow') ? entry.code.slice(5)
    : entry.code === 'Space' ? 'Space'
    : entry.code;
  parts.push(key);
  return parts.join('+');
}

function toggleAllWindows() {
  if (!win || win.isDestroyed()) return false;
  bossHidden = !bossHidden;
  if (bossHidden) {
    win.hide();
    for (const child of previewWindows.values()) {
      if (!child.isDestroyed()) child.hide();
    }
  } else {
    win.show();
    win.focus();
    for (const child of previewWindows.values()) {
      if (!child.isDestroyed()) child.show();
    }
  }
  return bossHidden;
}

function registerBossShortcut() {
  if (process.env.UU_QA_DIR) return;
  if (bossShortcutAccelerator) {
    try { globalShortcut.unregister(bossShortcutAccelerator); } catch {}
    bossShortcutAccelerator = null;
  }
  const shortcuts = readLocalShortcuts(profile?.localShortcuts);
  const acc = toElectronAccelerator(shortcuts.hideAllWindows);
  if (!acc) return;
  try {
    if (globalShortcut.register(acc, () => toggleAllWindows())) bossShortcutAccelerator = acc;
  } catch {}
}

function bindIpc(encoder) {
  handle('remote:encoder-preference', async () => (await encoder)?.preferred());
  handle('remote:encoder-observation', async ({ profile, hardware } = {}) => {
    if (active?.role === 'host') (await encoder)?.record(profile, hardware);
  });
  bindClientLockIpc();
  handleSetting('remote:check-update', async () => {
    if (updating) throw Error('正在下载更新。');
    availableUpdate = undefined;
    const current = app.getVersion();
    const offer = await checkRelease(current);
    availableUpdate = offer;
    return { current, available: offer?.version, canInstall: app.isPackaged };
  });
  handleSetting('remote:install-update', async () => {
    if (!app.isPackaged || !availableUpdate || updating) throw Error('请先检查可安装的更新。');
    if (active || activeFileSession || controllerRecovery) throw Error('请结束当前远程连接后再更新。');
    const lockRevision = clientLockRevision;
    const offer = availableUpdate;
    updating = true;
    try {
      await installPortableRelease(path.dirname(process.execPath), offer, () => {
        requireUnlockedSettings(lockRevision);
        if (active || activeFileSession || controllerRecovery || stopping) throw Error('请结束当前远程连接后再更新。');
        stopping = true;
        setImmediate(() => app.quit());
      });
    } finally {
      updating = false;
    }
  });
  handle('remote:profile', () => {
    let launchAtLogin = false;
    try { launchAtLogin = Boolean(app.getLoginItemSettings().openAtLogin); } catch {}
    return {
      id: profile.id, origin: profile.origin, name: profile.name, ready, hosting: allowHosting, hostingPaused,
      restoreHosting: profile.startupDisplay !== null,
      relayFallbackEnabled: profile.relayFallbackEnabled === true,
      minimizeToTray: profile.minimizeToTray !== false,
      preventSleep: profile.preventSleep !== false,
      lockOnDisconnect: profile.lockOnDisconnect === true,
      keepSessionOnLock: profile.keepSessionOnLock !== false,
      displayModesEnabled: profile.displayModesEnabled === true,
      hostOutputMuteAllowed: profile.hostOutputMuteAllowed === true,
      virtualDisplayAllowed: profile.virtualDisplayAllowed === true,
      headlessVirtualDisplay: profile.headlessVirtualDisplay === true,
      virtualGamepadAllowed: profile.virtualGamepadAllowed === true,
      diskMountAllowed: profile.diskMountAllowed === true,
      wolRelayAllowed: profile.wolRelayAllowed === true,
      privacySettings: privacySettings(profile.privacySettings),
      privacyWallpaperSet: fs.existsSync(privacyWallpaperPath()),
      launchAtLogin,
      localShortcuts: readLocalShortcuts(profile.localShortcuts),
      clientLock: clientLock.status(),
      remoteFolder: remoteFolderConfig(),
      deviceShortcutsSupported,
      deviceOrganization: deviceOrganization(),
      hiddenDevices: hiddenDeviceIds(),
      devices: localDevices(),
      privacyActive: Boolean(privacyScreen?.enabled),
      macs: getHostMacs().map((item) => item.mac),
      selectedDisplay, stuns: stunServers(profile.origin), displays: allDisplaysInfo()
    };
  });

  handleSetting('remote:device-organization', changeDeviceOrganization);
  handleSetting('remote:local-shortcuts', (value) => {
    const localShortcuts = validateLocalShortcuts(value);
    const updated = { ...profile, localShortcuts };
    persistProfile(updated);
    profile = updated;
    registerBossShortcut();
    return localShortcuts;
  });
  handle('remote:host-apps-list', () => publicApplications(hostApplications(profile.hostApplications)));
  handleSetting('remote:host-apps-add', addHostApp);
  handleSetting('remote:host-apps-remove', removeHostApp);
  handle('remote:folder-config', remoteFolderConfig);
  handleSetting('remote:folder-choose', chooseRemoteFolder);
  handleSetting('remote:folder-clear', () => saveRemoteFolder(null));
  handle('remote:folder-route', setRemoteFolderRoute);
  handle('remote:folder-list', ({ id, folder, filter, offset } = {}) =>
    runRemoteFolderOperation(id, ({ browser }) => browser.list(folder, filter, offset)));
  handle('remote:folder-offer', ({ id, entry, preview } = {}) =>
    runRemoteFolderOperation(id, ({ browser, cancel }) => transfers.prepareRemoteFolderFile(id, browser, entry, cancel.signal, preview === true)));
  handle('remote:folder-admit', ({ session: id, id: fileId } = {}) => {
    const session = findSession(id);
    const scope = session?.remoteFolderScope;
    if (!scope || session.id !== id || !session.remoteFolderRouteVerified || !canBrowseRemoteFolder(session)) return false;
    return transfers.admitRemoteFolderOffer(id, fileId, scope.cancel.signal);
  });
  handle('remote:host-drop-window', (open) => toggleHostDropWindow(open === true));
  ipcMain.handle('remote:host-drop-enqueue', (event, filenames) => {
    if (!hostDropWindow || event.sender !== hostDropWindow.webContents || !Array.isArray(filenames) || !filenames.length) return false;
    const valid = filenames.filter((f) => typeof f === 'string' && path.isAbsolute(f)).slice(0, 32);
    if (!valid.length) return false;
    const hostSession = (activeFileSession?.role === 'host' && activeFileSession.permission.includes('files')) ? activeFileSession :
      (active?.role === 'host' && active.permission.includes('files')) ? active : null;
    if (!hostSession) return false;
    announce('host-drop-files', { id: hostSession.id, filenames: valid });
    return true;
  });
  handle('remote:session-apps-route', setSessionAppsRoute);
  handle('remote:session-apps', (id) => canUseSessionApps(id) ? publicApplications(hostApplications(profile.hostApplications)) : null);
  handle('remote:session-app-launch', launchSessionApp);
  handle('remote:tcp-mappings', () => localTcpMappings());
  handleSetting('remote:tcp-mapping-add', approveTcpMapping);
  handleSetting('remote:tcp-mapping-remove', (id) => {
    if (!tcpMappingId(id)) throw Error('端口映射标识无效。');
    return saveTcpMappings(localTcpMappings().filter((entry) => entry.id !== id));
  });
  handle('remote:tcp-map-session', tcpMappingSession);
  handle('remote:tcp-map-receive', ({ id, token, packet } = {}) => {
    const owner = withTcpMapping({ id, token });
    return Boolean(owner && owner.transport.receive(packet));
  });
  handle('remote:tcp-map-sent', ({ id, token } = {}) => {
    const owner = withTcpMapping({ id, token });
    if (!owner) return false;
    owner.queued = Math.max(0, owner.queued - 1);
    if (owner.queued === 0) {
      clearTimeout(owner.timeout);
      owner.timeout = undefined;
    }
    return true;
  });
  handle('remote:tcp-map-listen', async ({ id, token, mappingId, port = 0 } = {}) => {
    const owner = withTcpMapping({ id, token });
    if (!owner || active?.role !== 'controller') return null;
    return owner.transport.listen(mappingId, port);
  });
  handle('remote:tcp-map-stop', ({ id, token, mappingId } = {}) => {
    const owner = withTcpMapping({ id, token });
    if (!owner || active?.role !== 'controller') return false;
    owner.transport.stopListener(mappingId);
    return true;
  });
  handle('remote:view-ink-open', openHostInk);
  handle('remote:view-ink-apply', applyHostInk);
  handle('remote:view-ink-close', ({ id, request }) => {
    if (!active?.hostInk || active.id !== id || active.hostInk.request !== request) return false;
    closeHostInk(active);
    return true;
  });
  handleSetting('remote:display-modes-enabled', setDisplayModesEnabled);
  handleSetting('remote:host-output-mute-allowed', setHostOutputMuteAllowed);
  handle('remote:host-output-mute', setHostOutputMute);
  handle('remote:host-output-mute-renew', renewHostOutputMute);
  handleSetting('remote:virtual-display-allowed', (enabled) => {
    if (typeof enabled !== 'boolean') throw Error('虚拟屏授权选项无效。');
    profile = { ...profile, virtualDisplayAllowed: enabled };
    persistProfile();
    return enabled;
  });
  handleSetting('remote:headless-virtual-display', (enabled) => {
    if (typeof enabled !== 'boolean') throw Error('无头主机选项无效。');
    profile = { ...profile, headlessVirtualDisplay: enabled };
    persistProfile();
    return enabled;
  });
  handleSetting('remote:virtual-gamepad-allowed', (enabled) => {
    if (typeof enabled !== 'boolean') throw Error('虚拟手柄授权选项无效。');
    profile = { ...profile, virtualGamepadAllowed: enabled };
    persistProfile();
    if (!enabled) stopHostGamepad();
    return enabled;
  });
  handle('remote:gamepad-probe', () => probeGamepadDriver(inputHelperPath()));
  handle('remote:gamepad-session', syncHostGamepadSession);
  handle('remote:gamepad-frame', applyHostGamepadFrame);
  handle('remote:gamepad-release', ({ id, seq } = {}) => {
    const owner = hostGamepad;
    if (active?.id !== id || !owner?.ready || owner.session !== active || !canUseHostGamepad(active) ||
        !isNewGamepadSequence(seq, active.gamepadSequence ?? null)) return false;
    active.gamepadSequence = seq;
    clearTimeout(owner.stateExpiry);
    if (owner.guardian.release()) return true;
    stopHostGamepad(active);
    return false;
  });
  handleSetting('remote:disk-mount-allowed', (enabled) => {
    if (typeof enabled !== 'boolean') throw Error('磁盘挂载授权选项无效。');
    profile = { ...profile, diskMountAllowed: enabled };
    persistProfile();
    if (!enabled && active?.role === 'host') closeDiskMount(active, true);
    return enabled;
  });
  handle('remote:disk-mount-probe', () => probeDiskMount(inputHelperPath()));
  handle('remote:disk-mount-session', diskMountSession);
  handle('remote:disk-mount-receive', ({ id, token, packet } = {}) => {
    const owner = withDiskMount({ id, token });
    return Boolean(owner && owner.transport.receive(packet));
  });
  handle('remote:disk-mount-start', async ({ id, token, readOnly = true, driveLetter = '' } = {}) => {
    const owner = withDiskMount({ id, token });
    if (!owner || active?.role !== 'controller') throw Error('磁盘挂载通道尚未就绪。');
    const selected = await showProtectedDialog(() => dialog.showOpenDialog(win, {
      title: '选择要挂载到远端电脑的本机目录或磁盘',
      properties: ['openDirectory', 'dontAddToRecent']
    }), new AbortController().signal);
    if (!selected || selected.canceled || !selected.filePaths?.length) return null;
    if (withDiskMount({ id, token }) !== owner) throw Error('远程会话状态已变化。');
    return owner.transport.startMount({ rootPath: selected.filePaths[0], readOnly: readOnly !== false, driveLetter });
  });
  handle('remote:disk-mount-unmount', ({ id, token } = {}) => {
    const owner = withDiskMount({ id, token });
    if (!owner) return false;
    owner.transport.unmount();
    return true;
  });
  handle('remote:virtual-display-state', () => queryVirtualDisplayState());
  handleSetting('remote:virtual-display-create', (spec) => createHostVirtualDisplay(spec));
  handleSetting('remote:virtual-display-remove', (slot) => {
    if (privacyScreen) throw Error('请先关闭防窥屏。');
    return removeHostVirtualDisplay(slot);
  });
  handle('remote:session-virtual-display', async ({ id, action, spec } = {}) => {
    const session = active;
    if (privacyScreen || !canUseRemoteVirtualDisplay(session) || session.id !== id) {
      return { ok: false, available: false, superScreen: false, wirelessDisplay: false, maxSlots: 4, monitors: [] };
    }
    if (action === 'query') {
      const state = await queryVirtualDisplayState();
      return { ok: true, available: state.driverInstalled, superScreen: superScreenSlot !== null,
        wirelessDisplay: wirelessDisplaySlot !== null, ...state };
    }
    if (action === 'create') {
      try {
        const res = await createHostVirtualDisplay(spec, session);
        return { ok: true, available: true, superScreen: superScreenSlot !== null,
          wirelessDisplay: wirelessDisplaySlot !== null, ...res };
      } catch { return { ok: false, available: virtualDisplayState.driverInstalled, ...virtualDisplayState }; }
    }
    if (action === 'remove') {
      try {
        if (!session.virtualSlots?.has(spec?.slot)) return { ok: false, available: true, ...virtualDisplayState };
        const state = await removeHostVirtualDisplay(spec?.slot);
        session.virtualSlots.delete(spec.slot);
        return { ok: true, available: state.driverInstalled, superScreen: superScreenSlot !== null,
          wirelessDisplay: wirelessDisplaySlot !== null, ...state };
      } catch { return { ok: false, available: virtualDisplayState.driverInstalled, ...virtualDisplayState }; }
    }
    if (action === 'super-enter') {
      const res = await enterSuperScreen(session, spec);
      return { ...res, available: virtualDisplayState.driverInstalled, superScreen: superScreenSlot !== null,
        wirelessDisplay: wirelessDisplaySlot !== null, ...(res.state || virtualDisplayState) };
    }
    if (action === 'super-exit') {
      session.virtualTopologyChanging = true;
      try {
        const res = await exitSuperScreen();
        return { ...res, available: virtualDisplayState.driverInstalled, superScreen: false,
          wirelessDisplay: wirelessDisplaySlot !== null, ...(res.state || virtualDisplayState) };
      } finally {
        session.virtualTopologyChanging = false;
      }
    }
    if (action === 'wireless-enter') {
      const res = await enterWirelessDisplay(session, spec);
      return { ...res, available: virtualDisplayState.driverInstalled, superScreen: superScreenSlot !== null,
        wirelessDisplay: wirelessDisplaySlot !== null, ...(res.state || virtualDisplayState) };
    }
    if (action === 'wireless-exit') {
      const res = await exitWirelessDisplay();
      return { ...res, available: virtualDisplayState.driverInstalled, superScreen: superScreenSlot !== null,
        wirelessDisplay: false, ...(res.state || virtualDisplayState) };
    }
    return { ok: false };
  });
  handle('remote:session-screen-modes', (id) => sessionScreenModes(id));
  handle('remote:session-screen-mode', (request) => isDisplayModeSize(request?.width, request?.height) ?
    sessionScreenModes(request.id, request) : null);
  handle('remote:session-mini-route', setSessionMiniRoute);
  handle('remote:session-mini', setSessionMini);
  handle('remote:session-mini-opacity', setSessionMiniOpacity);
  handle('remote:preview-window-options', ({ frameName, alwaysOnTop, opacity } = {}) => {
    const child = previewWindows.get(frameName);
    if (!child || child.isDestroyed()) return false;
    if (typeof alwaysOnTop === 'boolean') child.setAlwaysOnTop(alwaysOnTop, alwaysOnTop ? 'floating' : 'normal');
    if (Number.isFinite(opacity)) child.setOpacity(Math.max(0.2, Math.min(1, opacity / 100)));
    return true;
  });
  handle('remote:toggle-all-windows', () => toggleAllWindows());
  handleSetting('remote:privacy-settings', (value) => {
    const settings = privacySettings(value);
    const next = { ...profile, privacySettings: settings };
    persistProfile(next);
    profile = next;
    return settings;
  });
  handleSetting('remote:privacy-wallpaper', (action) => {
    if (action === 'choose') return choosePrivacyWallpaper();
    if (action !== 'clear') throw Error('不支持的壁纸操作。');
    fs.rmSync(privacyWallpaperPath(), { force: true });
    return false;
  });
  handleSetting('remote:wol-relay-allowed', (enabled) => {
    if (typeof enabled !== 'boolean') throw Error('WoL 代理选项无效。');
    profile = { ...profile, wolRelayAllowed: enabled };
    persistProfile();
    return enabled;
  });
  handle('remote:wake-relay', ({ relayPeer, mac } = {}) => {
    if (!ready || !idPattern.test(relayPeer) || relayPeer === profile.id) throw Error('代理设备离线或无效。');
    const targetMac = normalizeMac(mac);
    if (!targetMac) throw Error('MAC 地址无效。');
    const sessionId = randomBytes(16).toString('base64url');
    if (!forward({ peer: relayPeer, id: sessionId }, 'wol', { mac: targetMac, issuedAt: Date.now() })) {
      throw Error('无法向信令服务器发送代理唤醒请求。');
    }
    return true;
  });
  handle('remote:wol-diagnostics', () => diagnoseWol());
  handle('remote:service-status', () => queryUnattendedServiceStatus());
  handleSetting('remote:create-device-shortcut', createDeviceShortcut);
  handle('remote:take-device-shortcut', () => {
    const descriptor = pendingDeviceShortcut;
    pendingDeviceShortcut = null;
    if (!descriptor) return null;
    if (canUseDeviceShortcut(descriptor)) return descriptor;
    announce('notice', { message: '快捷方式的配对授权已失效，或与当前信令服务不匹配。' });
    return null;
  });

  handle('remote:key-mapping', ({ peer, origin, rows }) => {
    if (!profile.name || origin !== profile.origin || typeof peer !== 'string' ||
        !idPattern.test(peer) || peer === profile.id) throw Error('设备标识无效。');
    const byOrigin = profile.keyMappings || {};
    const byPeer = byOrigin[profile.origin] || {};
    if (rows === undefined) return validateKeyboardMap(byPeer[peer]) || [];
    requireUnlockedSettings();
    const mapping = validateKeyboardMap(rows);
    if (!mapping) throw Error('请为每个实体键选择一个有效的映射目标。');
    const next = { ...byPeer };
    if (mapping.length) next[peer] = mapping;
    else delete next[peer];
    const value = { ...profile, keyMappings: { ...byOrigin, [profile.origin]: next } };
    persistProfile(value);
    profile = value;
    return mapping;
  });

  handleSetting('remote:audio-mode', ({ peer, audioMode }) => {
    const device = typeof peer === 'string' && idPattern.test(peer) && profile.trustedHosts[peer];
    if (!Array.isArray(device?.permissions)) throw Error('请先为这台设备完成配对。');
    const mode = validateAudioMode(audioMode);
    const value = { ...profile, trustedHosts: { ...profile.trustedHosts, [peer]: { ...device, audioMode: mode } } };
    persistProfile(value);
    profile = value;
    publishLocalDevices();
    requestDevicePresence();
    return mode;
  });

  handle('remote:session-video-quality', ({ id, quality } = {}) => {
    const session = active;
    const allowed = ready && session?.role === 'controller' && session.id === id && !session.fileOnly &&
      rememberedPermissions(session.peer, ['view']);
    if (quality === undefined) return allowed ? videoQualityChoice(profile.videoQualityByOrigin, profile.origin, session.peer) : null;
    if (!allowed || clientLocked() || clientLockPrompt || !session.authenticated || !session.permission.includes('view')) return false;
    const validated = verifiedQualityPreference(quality);
    if (!validated) return false;
    if ((validated.preset && !session.qualityPresets) ||
        (validated.bitrateKbps > 0 && validated.bitrateKbps > (session.maxCustomBitrateKbps ?? 0))) return false;
    const choices = updateVideoQualityChoice(profile.videoQualityByOrigin, profile.origin, session.peer, validated);
    const value = { ...profile, videoQualityByOrigin: choices };
    persistProfile(value);
    profile = value;
    return true;
  });

  handleSetting('remote:preferences', ({ minimizeToTray, preventSleep, lockOnDisconnect, keepSessionOnLock, launchAtLogin }) => {
    if (typeof minimizeToTray === 'boolean') profile.minimizeToTray = minimizeToTray;
    if (typeof preventSleep === 'boolean') profile.preventSleep = preventSleep;
    if (typeof lockOnDisconnect === 'boolean') profile.lockOnDisconnect = lockOnDisconnect;
    if (typeof keepSessionOnLock === 'boolean') profile.keepSessionOnLock = keepSessionOnLock;
    persistProfile();
    if (typeof launchAtLogin === 'boolean' && app.isPackaged) {
      try { app.setLoginItemSettings({ openAtLogin: launchAtLogin }); } catch {}
    }
    updatePowerSaveBlocker();
    return true;
  });

  handle('remote:power', async ({ id, action, request } = {}) => {
    const session = active;
    if (!canHostInput(id, action === 'cad') || !session.established || session.restartPending || session.powerInFlight ||
        !['lock', 'restart', 'shutdown', 'cad'].includes(action)) return false;
    if (request !== undefined) {
      if (typeof request !== 'string' || !/^[a-f0-9]{32}$/.test(request)) return false;
      session.powerRequests ??= new Set();
      if (session.powerRequests.has(request) || session.powerRequests.size >= 64) return false;
      session.powerRequests.add(request);
    }
    session.powerInFlight = true;
    try {
      return await executePowerAction(action);
    } finally {
      session.powerInFlight = false;
    }
  });

  handle('remote:windows-sign-in', async ({ id, password } = {}) => {
    const session = active;
    if (!session?.secureDesktop || !canHostInput(id, true) || !session.established || session.restartPending ||
        session.signInInFlight) return false;
    if (password === undefined) return runWindowsSignIn('--windows-sign-in-available');
    if (!windowsSignInPassword(password)) return false;
    session.signInInFlight = true;
    try {
      return await runWindowsSignIn('--windows-sign-in', password);
    } finally {
      session.signInInFlight = false;
    }
  });

  handle('remote:windows-password', ({ id, password } = {}) => {
    const session = active;
    if (!ready || session?.id !== id || session.role !== 'controller' || !session.authenticated || !session.established ||
        session.restartPending || session.viewOnlyOverride || !session.permission.includes('input') ||
        !rememberedPermissions(session.peer, ['view', 'input']) || clientLocked() || clientLockPrompt) return null;
    const entry = profile.trustedHosts[session.peer];
    if (password === undefined) return windowsSignInPassword(entry.windowsPassword) ? entry.windowsPassword : null;
    if (password !== null && !windowsSignInPassword(password)) return false;
    const updated = { ...entry };
    if (password === null) delete updated.windowsPassword;
    else updated.windowsPassword = password;
    const next = { ...profile, trustedHosts: { ...profile.trustedHosts, [session.peer]: updated } };
    persistProfile(next);
    profile = next;
    return true;
  });

  handle('remote:save-macs', ({ peer, macs }) => {
    if (clientLocked() || clientLockPrompt || !idPattern.test(peer) || !Array.isArray(macs)) return false;
    const valid = [...new Set(macs.map(normalizeMac).filter(Boolean))].slice(0, 6);
    if (!valid.length) return false;
    profile.trustedHosts[peer] = { ...(profile.trustedHosts[peer] || {}), macs: valid };
    persistProfile();
    publishLocalDevices();
    requestDevicePresence();
    return true;
  });

  handle('remote:wake', async ({ peer, mac }) => {
    let targetMac = normalizeMac(mac);
    if (!targetMac && idPattern.test(peer)) {
      targetMac = normalizeMac(profile.trustedHosts[peer]?.macs?.[0]);
    }
    if (!targetMac) throw Error('未记录该设备的网卡 MAC 地址。');
    return sendMagicPacket(targetMac);
  });

  handle('remote:switch-display', ({ id, display }) => {
    if (!canShareScreen() || active.id !== id) {
      throw Error('当前会话无法切换显示器。');
    }
    preventModeMonitorSwitch(active, display);
    const approval = active.switchCapture;
    if (!approval || approval.display !== display || approval.expires <= performance.now()) {
      throw Error('新显示器的采集未获批准或已过期。');
    }
    active.switchCapture = undefined;
    const target = findDisplay(display);
    if (!target) throw Error('目标显示器不可用。');
    const previousDisplay = active.screen;
    if (display !== previousDisplay) {
      switchSessionHdrMedia(active, target, display);
      closeHostInk(active, true);
      if (active.previewCaptures?.has(display) || active.previewCapture?.display === display ||
          active.previewCaptureGrant?.display === display) {
        revokePreviewInput(active, true, true, display);
      }
      revokePreviewInput(active, false, true);
      releaseScreenMode(active);
    }
    active.screen = display;
    if (display !== previousDisplay && canHostInput(active.id) &&
        typeof screen.getCursorScreenPoint === 'function' &&
        pointOutsideBounds(screen.getCursorScreenPoint(), target.bounds)) {
      input({ id: active.id, event: { type: 'move', x: 0.5, y: 0.5 } });
    }
    if (!privacyScreen && profile.trustedControllers[active.peer] && superScreenSlot === null && wirelessDisplaySlot === null &&
        !(active.virtualSlots?.size > 0) && validPreferredDisplay(display) &&
        profile.trustedControllers[active.peer].preferredDisplay !== display) {
      profile.trustedControllers[active.peer].preferredDisplay = display;
      try { persistProfile(); } catch {}
    }
    announce('display-change');
    return { current: active.screen, displays: allDisplaysInfo(), hdrRequest: active.hdrMedia?.request };
  });

  handle('remote:privacy', ({ id, enabled, remotely } = {}) => {
    const session = active;
    if (!canShareScreen(session) || session.id !== id || typeof enabled !== 'boolean' || typeof remotely !== 'boolean') return;
    if (remotely && !canHostInput(id)) return privacyState(Boolean(privacyScreen?.enabled), 'permission');
    return beginPrivacyChange(session, enabled, remotely);
  });

  handleSetting('remote:enroll', async ({ origin, name, token }) => {
    const revision = clientLockRevision;
    if (active || profile.name) throw Error('此设备已登记。');
    const target = validateOrigin(origin);
    const label = typeof name === 'string' ? name.trim() : '';
    if (!label || label.length > 64 || /\p{Cc}/u.test(label)) throw Error('请输入有效的设备名称。');
    const invite = typeof token === 'string' ? token.trim() : '';
    if (!/^[A-Za-z0-9_-]{43}$/.test(invite)) throw Error('请粘贴信令服务器生成的完整登记令牌（43 位）。');
    let status;
    try {
      const route = await signalingRoute(signalProxyPreference(), target);
      try { status = await postEnrollment(target, { id: profile.id, name: '设备', token: invite }, route.agent); }
      finally { route.agent?.destroy(); }
    } catch {
      throw Error('无法连接信令服务器，请检查地址和网络后重试。');
    }
    if (status === 400 || status === 403) throw Error('登记令牌无效、已使用或过期，请生成新令牌。');
    if (status === 429) throw Error('登记尝试过于频繁，请稍后重试。');
    if (status !== 200) throw Error('信令服务器无法完成登记，请检查服务器地址和服务状态。');
    requireUnlockedSettings(revision);
    profile.origin = target;
    profile.name = label;
    persistProfile();
    restoreStartupHosting();
    updatePowerSaveBlocker();
    updateTrayMenu();
    connect();
  });

  handle('remote:list', requestDevicePresence);
  handleSetting('remote:copy-device-id', () => {
    if (!profile.name) throw Error('请先登记本机。');
    clipboard.writeText(profile.id);
  });
  handleSetting('remote:save-device', ({ peer, name }) => {
    if (!profile.name || !canonicalPeer(peer) || peer === profile.id) throw Error('请输入另一台设备的完整 ID。');
    const label = typeof name === 'string' ? name.trim() : '';
    if (!label || label.length > 64 || /\p{Cc}/u.test(label)) throw Error('请输入 1 至 64 个字符的设备名称。');
    const contacts = profile.contactsByOrigin?.[profile.origin] || {};
    const known = localDevices();
    if (known.length >= LOCAL_DEVICE_LIMIT && !known.some(({ id }) => id === peer)) {
      throw Error('本机设备列表已满。');
    }
    const hidden = hiddenDeviceIds().filter((id) => id !== peer);
    const value = { ...profile, contactsByOrigin: { ...profile.contactsByOrigin, [profile.origin]: { ...contacts, [peer]: label } },
      hiddenDevicesByOrigin: { ...profile.hiddenDevicesByOrigin, [profile.origin]: hidden } };
    persistProfile(value);
    profile = value;
    publishLocalDevices();
    requestDevicePresence();
    return hidden;
  });
  handleSetting('remote:proxy-config', (request) => {
    if (request === undefined) return publicProxy(signalProxyPreference());
    if (active || controllerRecovery) throw Error('请先结束远程会话，再修改网络代理。');
    const next = readProxy(request, signalProxyPreference());
    if (!next) throw Error('请检查代理协议、地址、端口和认证信息。');
    const updated = { ...profile, signalProxy: next };
    persistProfile(updated);
    profile = updated;
    hostRecovery = undefined;
    if (profile.name) {
      announce('offline');
      void connect();
    }
    return publicProxy(next);
  });
  handleSetting('remote:proxy-test', async ({ preference, origin } = {}) => {
    const target = validateOrigin(origin || profile.origin);
    const choice = readProxy(preference, signalProxyPreference());
    if (!choice) throw Error('请检查代理协议、地址、端口和认证信息。');
    let route;
    try {
      route = await signalingRoute(choice, target);
      const status = await checkSignalHealth(target, route.agent);
      return { ok: status === 200, route: route.route };
    } catch { return { ok: false }; }
    finally { route?.agent?.destroy(); }
  });
  handle('remote:cli-ready', () => { cliRendererReady = true; });
  handle('remote:controller-failure', ({ id, reason } = {}) => {
    const session = findSession(id);
    if (!session || session.role !== 'controller') return false;
    const message = reason === 'no-answer' ? '被控电脑未回应连接。' :
      reason === 'direct-unavailable' ? '没有建立 UDP P2P 直连。' : '本机无法初始化远控连接。';
    if (session === activeFileSession) {
      closeFileSession(message, session.offerSent === true);
    } else {
      closeSession(message, session.offerSent === true);
      cliFailure = { deviceId: session.peer, connectionState: 'failed', lastError: message };
    }
    return true;
  });
  handle('remote:hosting', async ({ enabled, display, restore, emergency }) => {
    const restricted = clientLocked() || Boolean(clientLockPrompt);
    if (restricted && (emergency !== true || enabled !== false || display !== undefined || restore !== undefined)) {
      requireUnlockedSettings();
    }
    let resolvedDisplay = display;
    if (enabled && !screen.getAllDisplays().some((item) => String(item.id) === resolvedDisplay)) {
      if (screen.getAllDisplays().length === 0 && profile.headlessVirtualDisplay === true) {
        resolvedDisplay = await ensureHeadlessVirtualDisplay();
      }
      if (!resolvedDisplay || !screen.getAllDisplays().some((item) => String(item.id) === resolvedDisplay)) {
        throw Error('请选择有效的显示器（无物理屏时请开启无头虚拟屏并安装驱动）。');
      }
    }
    if (enabled && privacyScreen) throw Error('请先关闭防窥屏。');
    if (!enabled || resolvedDisplay !== selectedDisplay) hostRecovery = undefined;
    if (active?.role === 'host' && (!enabled || resolvedDisplay !== selectedDisplay)) closeSession('本机已停止屏幕共享。', true);
    if (activeFileSession?.role === 'host' && !enabled) closeFileSession('本机已停止被控共享。', true);
    if (!enabled) clearDeviceLogins();
    allowHosting = enabled === true;
    selectedDisplay = allowHosting ? resolvedDisplay : undefined;
    refreshDesktopStandby();
    const startupDisplay = allowHosting && restore === true ? resolvedDisplay : null;
    if (!restricted && profile.startupDisplay !== startupDisplay) {
      profile.startupDisplay = startupDisplay;
      persistProfile();
    }
    if (!allowHosting) {
      hostCode = undefined;
      announce('pin-cleared');
    }
    updatePowerSaveBlocker();
    updateTrayMenu();
    return allowHosting;
  });

  handleSetting('remote:pin', () => {
    if (!allowHosting || hostingPaused || active) throw Error('请开启被控功能，结束现有连接后再配对。');
    hostCode = { secret: randomBytes(16), expires: Date.now() + 5 * 60 * 1000 };
    return { pin: hostCode.secret.toString('base64url'), expires: hostCode.expires };
  });

  handle('remote:open', ({ peer, pin, permissions, audioMode, quickView }) => {
    const session = openController(peer, pin, permissions, audioMode, undefined, quickView === true);
    clearControllerRecovery();
    hostRecovery = undefined;
    return { id: session.id, directOnly: true, audioMode: session.audioMode, diagnosticId: diagnosticId(session) };
  });

  handleSetting('remote:relay-fallback', (enabled) => {
    if (typeof enabled !== 'boolean') throw Error('无效的中继设置。');
    const next = { ...profile, relayFallbackEnabled: enabled };
    persistProfile(next);
    profile = next;
    return enabled;
  });

  handle('remote:turn', (id) => requestTurnIce(findSession(id)));

  handle('remote:login-signal', ({ id, kind, payload } = {}) => {
    if (kind === 'expired' && active?.id === id && active.loginId && !active.established) {
      closeSession('预连接已失效。', true, false, false, 'login-expired');
      return false;
    }
    const login = deviceLogins.get(id);
    if (!login) return false;
    if (login.activating && kind !== 'close') return false;
    if (kind === 'close' || !canLogin(login.peer)) {
      endDeviceLogin(id);
      return false;
    }
    if (kind === 'connected' && login.answered && !login.confirmed) {
      login.confirmed = true;
      prepareLoginCapture(login);
      return true;
    }
    if (kind === 'answer' && !login.answered && hasFileOnlySdp(payload?.sdp) &&
        !fingerprints(payload.sdp, true).includes(',')) {
      login.answered = forward(login, 'answer', { deviceLogin: true, directOnly: true, issuedAt: Date.now(),
        challenge: login.challenge, sdp: partitionDescription(payload.sdp, false, true).sdp });
      return login.answered;
    }
    if (kind === 'candidate' && payload?.candidate?.candidate?.length <= 2048 && isDirectUdpCandidate(payload.candidate.candidate)) {
      return forward(login, kind, { candidate: payload.candidate });
    }
    return false;
  });
  handle('remote:signal', ({ id, kind, payload }) => {
    const session = findSession(id);
    if (!session || id !== session.id || !ready || !kinds.has(kind)) {
      // Local ICE gathering can deliver a final candidate after a signed close.
      if (kind === 'candidate') return false;
      throw Error('会话已关闭。');
    }
    if (kind === 'close') {
      if (session === activeFileSession) return closeFileSession('已断开独立文件会话。', true);
      return closeSession('已断开连接。', true);
    }
    if (kind === 'offer' && session.role === 'controller') {
      const dataOnly = session.fileOnly || session.tcpOnly;
      fingerprints(payload.sdp, dataOnly);
      if (!dataOnly && !matchesAudioOffer(payload.sdp, session.audioMode)) throw Error('会话协商与已选声音模式不符。');
      const restart = payload.restart === true && session.authenticated && !session.restartPending;
      if ((payload.restart === true && !restart) || (session.offerSent && !restart)) throw Error('重复的会话请求。');
      if (restart && !session.directRestart) throw Error('对端未支持连接恢复。');
      const turn = restart && payload.turn === true;
      if ((turn && (!session.relayFallback || !session.relayIceIssued)) ||
          (session.usingRelay && !turn)) throw Error('本次中继未取得双方授权。');
      session.usingRelay = turn;
      if (!restart && session.recoverFrom && performance.now() >= session.recoveryExpires) return false;
      session.offerSent = true;
      clearTimeout(session.cliStartTimeout);
      session.cliStartTimeout = undefined;
      session.restartPending = restart;
      if (restart) {
        closeTcpMapping(session, true);
    closeDiskMount(session, true);
    stopHostGamepad(session);
        session.miniRouteGeneration = (session.miniRouteGeneration || 0) + 1;
        session.miniRouteVerified = false;
        session.remoteFolderRouteVerified = false;
        void closeRemotePreview(session.id).catch(() => {});
        leaveSessionMini(session);
      }
      const proof = !restart && session.pairSecret ? pairingProof(session.pairSecret, profile.id, session.peer, id).toString('base64url') : undefined;
      const { sdp, localCandidates } = partitionDescription(payload.sdp, !session.authenticated, !turn, turn);
      if (!restart) session.cursorOffer = !dataOnly && session.requested.includes('view') && payload.cursorOverlay === true;
      session.localCandidates.push(...localCandidates);
      const initialQuality = !restart && !dataOnly && !session.pairSecret && rememberedPermissions(session.peer, ['view'])
        ? startupVideoQuality(videoQualityChoice(profile.videoQualityByOrigin, profile.origin, session.peer)) : undefined;
      if (!restart) session.initialQuality = initialQuality;
      return forward(session, kind, { sdp, permissions: session.requested, proof, issuedAt: Date.now(), restart,
        fastSignaling: signalingRttMs < 100,
        directOnly: !turn,
        relayFallback: !restart && session.wantsRelayFallback ? true : undefined,
        cursorOverlay: session.cursorOffer || undefined,
        initialQuality,
        separateAudio: session.audioMode === 'separate' ? true : undefined,
        recoverFrom: restart ? undefined : session.recoverFrom,
        turn: restart ? turn : undefined });
    }
    if (kind === 'answer' && session.role === 'host' && session.authorized) {
      fingerprints(payload.sdp, session.fileOnly || session.tcpOnly);
      const restart = payload.restart === true;
      if (restart !== Boolean(session.restartPending)) return false;
      const separateAudio = session.separateAudio && hasSeparateAudio(payload.sdp);
      if (restart && separateAudio !== session.separateAudioApplied) throw Error('恢复连接时音画模式发生变化。');
      const proof = !restart && session.pairSecret ? pairingProof(session.pairSecret, profile.id, session.peer, id).toString('base64url') : undefined;
      const allowed = profile.trustedControllers[session.peer]?.permissions;
      const reconnectable = !!allowed && (session.tcpOnly
        ? allowed.includes('input')
        : session.permission.every((permission) => allowed.includes(permission)));
      session.pairSecret = undefined;
      const turn = restart && session.usingRelay === true;
      if (turn && !session.relayIceIssued) return false;
      const { sdp } = partitionDescription(payload.sdp, false, !turn, turn);
      // The signed flag authorizes an independent cursor channel. The renderer can activate it after the first video source is usable.
      const cursorOverlay = restart ? session.cursorOverlay : Boolean(session.cursorOffer && payload.cursorOverlay === true);
      const captureConfirmed = payload.startupCaptureToken === undefined || Boolean(cursorOverlay &&
        session.nativeCapture?.worker.usable() && payload.startupCaptureToken === session.nativeCapture.target.token);
      const initialQualityApplied = !restart && reconnectable && captureConfirmed
        ? confirmedStartupQuality(session.initialQuality, payload.initialQualityApplied, { allowHdr: true }) : undefined;
      const sent = forward(session, kind, { sdp, permissions: session.permission, proof,
        directOnly: !turn,
        turn: turn || undefined,
        relayFallback: !restart && session.relayFallback ? true : undefined,
        cursorOverlay: cursorOverlay || undefined,
        maxCustomBitrateKbps: session.permission.includes('view') ? maxCustomBitrateKbps : undefined,
        qualityPresets: session.permission.includes('view') ? true : undefined,
        initialQualityApplied,
        separateAudio: separateAudio || undefined,
        remembered: !!allowed, authorizedPermissions: allowed,
        sessionReconnect: !restart && reconnectable ? true : undefined,
        recoverFrom: restart ? undefined : session.recoverFrom,
        inputFeatures: session.permission.includes('input') ? ['chord', 'trackmove', 'motion-v1', 'trackpad-v1'] : [],
        directRestart: restart ? undefined : true, repeatDirectRestart: restart ? undefined : true,
        issuedAt: Date.now(), restart });
      if (sent) {
        if (restart) session.restartPending = false;
        else {
          session.directRestart = true;
          session.reconnectable = reconnectable;
          session.separateAudioApplied = separateAudio;
          session.cursorOverlay = cursorOverlay;
          session.initialHdrApproved = initialQualityApplied?.hdr === true;
          if (!session.initialHdrApproved && session.hdrMedia?.preparing) stopSessionHdrMedia(session);
        }
      }
      return sent && { cursorOverlay, initialQualityApplied: Boolean(initialQualityApplied) };
    }
    if (kind === 'candidate' && payload.candidate && typeof payload.candidate.candidate === 'string' &&
        payload.candidate.candidate.length <= 2048) {
      if ((session.role === 'controller' && session.offerSent) || (session.role === 'host' && session.authorized)) {
        const scope = candidateScope(payload.candidate.candidate);
        if (!(session.usingRelay ? isRelayUdpCandidate : isDirectUdpCandidate)(payload.candidate.candidate)) return false;
        if (scope === 'local' && session.role === 'controller' && !session.authenticated) {
          if (session.localCandidates.length < 96) session.localCandidates.push(payload.candidate);
          return true;
        }
        return forward(session, kind, { candidate: payload.candidate });
      }
    }
    return false;
  });

  handle('remote:established', (id) => {
    const session = findSession(id);
    if (!ready || !session || !(session.authenticated || session.authorized)) return false;
    const firstConnection = !session.established;
    session.established = true;
    if (firstConnection && !inputHelper && !inputDrain && canHostInput(id)) startInputHelper();
    if (firstConnection && privacyScreen?.session === session && privacyScreen.enabled) applyPrivacyAutoMute(privacyScreen);
    clearTimeout(session.recoveryTimeout);
    if (session.role === 'host') updateTrayMenu();
    return true;
  });
  handle('remote:close', (id) => {
    if (id !== undefined && activeFileSession?.id === id) {
      closeFileSession('已断开独立文件会话。', true);
      return true;
    }
    if (id === undefined && !active && activeFileSession) {
      closeFileSession('已断开独立文件会话。', true);
      return true;
    }
    if (id !== undefined && id !== active?.id) return false;
    const outgoing = active?.role === 'controller' || controllerRecovery;
    if (active?.role === 'controller') active.cliCanceled = true;
    closeSession('已断开连接。', true);
    if (outgoing) cliFailure = undefined;
    return true;
  });
  async function startSessionNativeCapture({ id, token, display } = {}) {
    const session = active;
    if (!canShareScreen(session) || session.id !== id || !session.cursorOffer || session.nativeCapture ||
        process.env.UU_QA_DIR || !sharedTexture?.importSharedTexture ||
        typeof token !== 'string' || !/^[a-f0-9-]{36}$/.test(token)) return false;
    if (display === undefined ? session.established :
        session.cursorOverlay !== true || display !== session.screen || session.restartPending) return false;
    const permittedDisplay = display ?? session.screen;
    const monitor = findDisplay(permittedDisplay);
    if (!monitor) return false;
    const [x, y, width, height] = physicalDisplayBounds(monitor);
    const bounds = { x, y, width, height };
    if (!bounds.width || !bounds.height || bounds.width > 8192 || bounds.height > 8192) return false;
    const binary = nativeCaptureBinary();
    if (!fs.existsSync(binary)) return false;
    const target = { frame: win.webContents.mainFrame, token };
    const available = () => canShareScreen(session, true) && session.nativeCapture?.target === target &&
      session.screen === permittedDisplay &&
      win && !win.isDestroyed() && win.webContents.mainFrame === target.frame &&
      target.frame.url === DISPLAY_URI;
    let prepared;
    if (session.preparedCapture && display === undefined) {
      if (session.secureDesktop || session.restartPending || clientLocked()) {
        stopSessionCapture(session);
        return false;
      }
      prepared = session.preparedCapture.take(bounds);
      session.preparedCapture = undefined;
      if (!prepared) return false;
    }
    const worker = openNativeCapture({ binary, bounds, target, sharedTexture, available, prepared,
      preferDxgi: !!prepared && !privacyScreen,
      maxFps: session.initialQuality?.fps || undefined,
      readbackOnHdr: true,
      readbackFrame: (frame) => target.frame.send('remote:native-capture-readback', { token, ...frame }),
      failed: () => { if (session.nativeCapture?.target === target) stopSessionCapture(session, true); },
      cursorChanged: (sample) => win.webContents.send('remote:native-capture-cursor', { token, sample }),
      bitmapReady: (bitmap) => win.webContents.send('remote:native-capture-cursor-bitmap', { token, bitmap }) });
    session.nativeCapture = { target, worker };
    // A prepared source must deliver a frame before replacing the normal capture path.
    const ready = await (display === undefined && !prepared ? worker.configured : worker.started);
    if (!ready || !worker.capturing()) return null;
    return { width: bounds.width, height: bounds.height, ...worker.displayColor() };
  }
  handle('remote:native-capture-start', startSessionNativeCapture);
  handle('remote:native-capture-readback-ack', ({ id, token, sequence } = {}) => {
    const session = active;
    const capture = session?.nativeCapture;
    return canShareScreen(session, true) && session.id === id && capture?.target.token === token &&
      capture.worker.acknowledgeReadback(sequence);
  });
  handle('remote:native-capture-rate', ({ id, token, fps } = {}) => {
    const session = active;
    const capture = session?.nativeCapture;
    if (!canShareScreen(session) || session.id !== id || !capture || capture.target.token !== token) return false;
    return capture.worker.setFrameRate(fps);
  });
  handle('remote:native-capture-stop', ({ id, token, failed } = {}) => {
    if (!active || active.id !== id || active.nativeCapture?.target.token !== token) return false;
    stopSessionCapture(active, failed === true);
    return true;
  });
  handle('remote:hdr-media-start', ({ id, request, relay, quality, maxHeight = 1080, avc = false, lan = false } = {}) => {
    const session = active;
    quality = verifiedQuality(quality);
    const startup = session?.initialHdrApproved && session.initialHdr && session.initialHdr.request === request &&
      session.initialHdr.maxHeight === maxHeight && relay === false &&
      confirmedStartupQuality(session.initialQuality, quality, { allowHdr: true });
    if (!canShareScreen(session) || session.id !== id || (!session.established && !startup) || session.secureDesktop ||
        session.restartPending || clientLocked() || process.env.UU_QA_DIR ||
        typeof request !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(request) ||
        typeof relay !== 'boolean' || relay !== (session.usingRelay === true) ||
        (avc === true ? !nativeAvcQuality(quality) || (quality.height && maxHeight > quality.height) : !quality?.hdr) ||
        ![720, 1080, 1440, 2160].includes(maxHeight)) return false;
    const media = session.hdrMedia;
    if (!media) return openSessionHdrMedia(session, request, quality, maxHeight, relay, false, !relay && lan === true);
    if (!startup || !media.preparing || media.request !== request || media.display !== session.screen) return false;
    media.preparing = false;
    if (media.pendingOffer) {
      announce('hdr-media-offer', media.pendingOffer);
      media.pendingOffer = undefined;
    }
    return true;
  });
  handle('remote:hdr-media-update', ({ id, request, quality, maxHeight } = {}) => {
    const session = active;
    if (!canShareScreen(session) || session.id !== id || !session.hdrMedia ||
        session.hdrMedia.request !== request) return false;
    const next = verifiedQuality(quality);
    const target = findDisplay(session.screen);
    const current = session.hdrMedia;
    const limit = maxHeight ?? current.maxHeight;
    if (![720, 1080, 1440, 2160].includes(limit)) return false;
    const compatible = current.quality.hdr ? next?.hdr : nativeAvcQuality(next);
    return Boolean(compatible && target && switchSessionHdrMedia(session, target, session.screen, next, limit));
  });
  handle('remote:hdr-media-answer', ({ id, request, sdp } = {}) => {
    const session = active;
    const media = session?.hdrMedia;
    return Boolean(canShareScreen(session) && session.id === id && session.established && media && !media.preparing && media.request === request &&
      media.display === session.screen && !session.secureDesktop && !session.restartPending &&
      media.worker?.answer(sdp));
  });
  handle('remote:hdr-media-stop', ({ id, request } = {}) => {
    if (!active?.hdrMedia || active.id !== id || active.hdrMedia.request !== request) return false;
    stopSessionHdrMedia(active);
    return true;
  });
  handle('remote:capture-request', async ({ id, display, purpose, refresh }) => {
    if (!canShareScreen() || active.id !== id) throw Error('本次连接未授权屏幕共享。');
    const session = active;
    if (purpose !== undefined && purpose !== 'preview') throw Error('屏幕采集用途无效。');
    const preview = purpose === 'preview';
    const target = preview || display !== undefined ? display : session.screen;
    if (typeof target !== 'string' || !findDisplay(target)) throw Error('目标显示器不可用。');
    if (!preview) {
      preventModeMonitorSwitch(session, target);
    }
    if (preview && target === session.screen) throw Error('请选择另一台显示器。');
    if (preview && privacyScreen) throw Error('请先关闭防窥屏。');
    const now = performance.now();
    if (session.captureRequest?.expires > now) throw Error('正在等待屏幕采集。');
    if (session.switchCapture?.expires > now) throw Error('正在切换主显示器。');
    const grant = { display: target, preview, generation: session.appRouteGeneration || 0,
      expires: now + DISPLAY_CAPTURE_MS, started: false };
    if (refresh === true) app.emit('uu-invalidate-desktop-sources', false);
    session.captureRequest = grant;
    session.switchCapture = undefined;
    const media = session.hdrMedia;
    if (media && !preview && target !== session.screen && session.established &&
        !session.secureDesktop && !session.restartPending && !clientLocked()) {
      const monitor = findDisplay(target);
      if (monitor) media.worker.prepareSource(hdrSource(monitor, media.quality, media.maxHeight));
    }
    try {
      await win.webContents.executeJavaScript('window.dispatchEvent(new Event("remote-capture-approved"))', true);
    } catch (error) {
      if (session.captureRequest === grant) session.captureRequest = undefined;
      if (session.switchCapture === grant) session.switchCapture = undefined;
      throw error;
    }
  });
  handle('remote:capture-abandon', ({ id, display, purpose }) => {
    if (!canShareScreen() || active.id !== id || typeof display !== 'string' ||
        (purpose !== undefined && purpose !== 'preview')) return false;
    const preview = purpose === 'preview';
    if (active.captureRequest?.display === display && active.captureRequest.preview === preview) active.captureRequest = undefined;
    if (!preview && active.switchCapture?.display === display) active.switchCapture = undefined;
    if (preview && active.previewCaptureGrant?.display === display) active.previewCaptureGrant = undefined;
    if (preview && (active.previewCaptures?.has(display) || active.previewCapture?.display === display)) {
      revokePreviewInput(active, true, true, display);
    }
    return true;
  });
  handleSetting('remote:forget', ({ peer }) => {
    if (typeof peer !== 'string' || !idPattern.test(peer) || peer === profile.id) throw Error('设备 ID 无效。');
    const trustedHosts = { ...profile.trustedHosts };
    const trustedControllers = { ...profile.trustedControllers };
    delete trustedHosts[peer];
    delete trustedControllers[peer];
    const hidden = [...new Set([...hiddenDeviceIds(), peer])];
    const contacts = profile.contactsByOrigin?.[profile.origin] || {};
    const value = { ...profile, trustedHosts, trustedControllers,
      contactsByOrigin: { ...profile.contactsByOrigin, [profile.origin]:
        { ...contacts, [peer]: contacts[peer] || '设备 · ' + peer.slice(-8) } },
      hiddenDevicesByOrigin: { ...profile.hiddenDevicesByOrigin, [profile.origin]: hidden },
      videoQualityByOrigin: updateVideoQualityChoice(profile.videoQualityByOrigin, profile.origin, peer, null) };
    persistProfile(value);
    profile = value;
    clearDeviceLogins(peer);
    refreshDesktopStandby();
    const message = '已删除该设备的本机配对。';
    if (active?.peer === peer) closeSession(message, true, false, false, active.role === 'host' ? 'authorization-revoked' : undefined);
    if (activeFileSession?.peer === peer) closeFileSession(message, true, false,
      activeFileSession.role === 'host' ? 'authorization-revoked' : undefined);
    if (controllerRecovery?.peer === peer) clearControllerRecovery(message);
    if (hostRecovery?.peer === peer) hostRecovery = undefined;
    publishLocalDevices();
    requestDevicePresence();
    return hidden;
  });
  handleSetting('remote:restore-device', ({ peer }) => {
    if (typeof peer !== 'string' || !idPattern.test(peer) || peer === profile.id) throw Error('设备 ID 无效。');
    const previous = hiddenDeviceIds();
    if (!previous.includes(peer)) return previous;
    const hidden = previous.filter((id) => id !== peer);
    const value = { ...profile,
      hiddenDevicesByOrigin: { ...profile.hiddenDevicesByOrigin, [profile.origin]: hidden } };
    persistProfile(value);
    profile = value;
    publishLocalDevices();
    requestDevicePresence();
    return hidden;
  });

  handle('remote:input', input);
  handle('remote:input-trackpad', inputTrackpad);
  handle('remote:preview-capture-confirm', confirmPreviewCapture);
  handle('remote:preview-input-bind', setPreviewInput);
  handle('remote:preview-input', previewInput);
  handle('remote:view-only', setSessionViewOnly);
  handle('remote:clipboard-read', ({ id }) => {
    if (!clipboardSession(id)) return null;
    return clipboard.readText().slice(0, 32768);
  });
  handle('remote:clipboard-write', ({ id, text }) => {
    if (!clipboardSession(id) || typeof text !== 'string' || text.length > 32768) return;
    lastObservedClipboard = text;
    clipboard.writeText(text);
  });
  handle('remote:clipboard-image-read', ({ id }) => clipboardImages.read(id));
  handle('remote:clipboard-image-write', ({ id, png }) => clipboardImages.write(id, png));
  handle('remote:clipboard-image-cancel', ({ id, purpose }) => clipboardImages.cancel(id, purpose));
  handle('file:send', ({ session }) => fileTransferPaused(session) ? null : transfers.newSend(session));
  handle('file:pick-send', ({ session }) => fileTransferPaused(session) ? null : transfers.pickSend(session));
  handle('file:pick-next', ({ session }) => transfers.pickNext(session));
  handle('file:pick-cancel', ({ session }) => transfers.cancelPick(session));
  handle('file:drop-send', async ({ session, filename } = {}) => {
    const owner = findSession(session);
    if (!owner || owner.id !== session || !owner.permission.includes('files') || fileTransferPaused(session) ||
        typeof filename !== 'string' || !path.isAbsolute(filename)) return null;
    if (owner.role === 'host') {
      const signal = AbortSignal.timeout(45_000);
      const approved = await showProtectedDialog(() => dialog.showMessageBox(win, {
        type: 'question', title: '确认发送本机文件', message: `将「${path.basename(filename).slice(0, 128)}」发送给当前远程设备？`,
        buttons: ['取消', '发送文件'], defaultId: 0, cancelId: 0, noLink: true, signal
      }), signal);
      if (approved?.response !== 1 || signal.aborted || findSession(session) !== owner || fileTransferPaused(session)) return null;
    }
    return transfers.newDroppedSend(session, filename);
  });
  handle('file:receive', ({ session, file }) => fileTransferPaused(session) ? null : transfers.startReceive(session, file));
  handle('file:receive-preview', ({ session, file }) => canReceiveRemotePreview(session) ? transfers.startPreview(session, file) : null);
  handle('file:finish-preview', ({ session, id }) => canReceiveRemotePreview(session) ? transfers.finishPreview(session, id, remoteMedia.publish) : null);
  handle('file:close-preview', ({ session, id }) => closeRemotePreview(session, id));
  handle('file:pick-folder', ({ session }) => fileTransferPaused(session) ? null : transfers.chooseFolder(session));
  handle('file:receive-folder', ({ session, manifest, resume }) =>
    fileTransferPaused(session) ? false : transfers.receiveFolder(session, manifest, resume === true));
  handle('file:skip-folder-prefix', ({ session, id, completed }) => transfers.skipFolderPrefix(session, id, completed));
  handle('file:open-folder-member', ({ session, id, index }) => transfers.openFolderFile(session, id, index));
  handle('file:receive-folder-member', ({ session, id, index, file }) => transfers.receiveFolderFile(session, id, index, file));
  handle('file:finish-folder', ({ session, direction, id }) => transfers.finishFolder(session, direction, id));
  handle('file:close-folder', ({ session, direction, id }) => transfers.closeFolder(session, direction, id));
  handle('file:read', ({ session, id, offset }) => transfers.read(session, id, offset));
  handle('file:write', ({ session, id, offset, bytes }) => transfers.write(session, id, offset, bytes));
  handle('file:finish', ({ session, id }) => transfers.finish(session, id));
  handle('file:close', ({ session, direction, id }) => transfers.close(session, direction, id));
}

function createWindow() {
  win = new BrowserWindow({
    title: `Own Remote v${app.getVersion()} — 模仿 UU 远程体验的自托管 P2P 远程桌面（Windows / Android）`,
    icon: APP_ICON, width: 1080, height: 800, minWidth: 720, minHeight: 640,
    autoHideMenuBar: true, backgroundColor: '#f3f5f9',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, devTools: !app.isPackaged }
  });

  win.on('page-title-updated', (event) => event.preventDefault());
  win.webContents.setWebRTCIPHandlingPolicy('default');
  win.webContents.setWindowOpenHandler(({ url, frameName, disposition }) => {
    if (url !== PREVIEW_WINDOW_URI || !PREVIEW_FRAME_PATTERN.test(frameName) || disposition !== 'new-window' ||
        win.webContents.mainFrame.url !== DISPLAY_URI || previewWindows.has(frameName) || previewWindows.size >= 4 ||
        !ready || active?.role !== 'controller' || !active.authenticated || !active.established ||
        active.fileOnly || !active.permission.includes('view')) {
      return { action: 'deny' };
    }
    return { action: 'allow', overrideBrowserWindowOptions: {
      title: '远端副屏', width: 960, height: 640, minWidth: 360, minHeight: 260,
      show: !process.env.UU_QA_DIR, autoHideMenuBar: true, backgroundColor: '#101621',
      webPreferences: { preload: undefined, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false,
        sandbox: true, devTools: false }
    } };
  });
  win.webContents.on('did-create-window', (child, details) => {
    const key = details.frameName;
    if (details.url !== PREVIEW_WINDOW_URI || !PREVIEW_FRAME_PATTERN.test(key) || previewWindows.has(key) || !active?.established) {
      child.destroy();
      return;
    }
    previewWindows.set(key, child);
    child.setMenu(null);
    child.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    child.webContents.on('will-navigate', (event) => {
      if (event.url !== PREVIEW_WINDOW_URI) event.preventDefault();
    });
    child.webContents.on('render-process-gone', () => { if (!child.isDestroyed()) child.destroy(); });
    child.once('closed', () => { if (previewWindows.get(key) === child) previewWindows.delete(key); });
  });
  win.on('session-end', () => {
    quitting = true;
    finishClientLockPrompt(clientLockPrompt);
    app.quit();
  });
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.on('did-start-loading', () => { cliRendererReady = false; });
  win.webContents.on('render-process-gone', () => {
    cliRendererReady = false;
    finishClientLockPrompt(clientLockPrompt);
    closeSession('客户端进程已结束。', true);
    closeFileSession('客户端进程已结束。', true);
  });
  const canLockPointer = (contents, details) => contents === win.webContents && details?.isMainFrame === true &&
    details.requestingUrl === DISPLAY_URI && active?.role === 'controller' && active.authenticated && active.established &&
    active.permission.includes('input') && !active.restartPending && !active.viewOnlyOverride && !clientLocked();
  win.webContents.session.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(permission === 'pointerLock' ? canLockPointer(contents, details) :
      permission === 'display-capture' && contents === win.webContents && canShareScreen()));
  win.webContents.session.setPermissionCheckHandler((contents, permission, origin, details) => {
    const trustedPage = (!contents || contents === win.webContents) &&
      (origin.startsWith('file:') || origin === '' || details?.requestingUrl === DISPLAY_URI);
    if (!trustedPage) return false;
    if (permission === 'pointerLock') return canLockPointer(contents, details);
    if (permission === 'display-capture') return contents === win.webContents && canShareScreen();
    // Allow Chromium's FilteringNetworkManager to enumerate non-default LAN interfaces
    // (e.g. Wi-Fi alongside a TUN/VPN default route) during an authorized device login or session while
    // setPermissionRequestHandler continues to deny getUserMedia mic/camera access.
    if (permission === 'media') return canEnumeratePeerInterfaces();
    return false;
  });
  let cachedDesktopSources = null;
  let desktopSourcesInFlight = null;
  let desktopSourcesRevision = 0;
  function invalidateDesktopSources(rewarm = false) {
    desktopSourcesRevision++;
    cachedDesktopSources = null;
    desktopSourcesInFlight = null;
    if (rewarm && !process.env.UU_QA_DIR) void refreshDesktopSources();
  }
  async function refreshDesktopSources() {
    if (desktopSourcesInFlight) return desktopSourcesInFlight;
    const revision = desktopSourcesRevision;
    const pending = desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } })
      .then((sources) => {
        if (revision !== desktopSourcesRevision) return [];
        cachedDesktopSources = sources;
        return sources;
      })
      .catch(() => [])
      .finally(() => {
        if (desktopSourcesInFlight === pending) desktopSourcesInFlight = null;
      });
    desktopSourcesInFlight = pending;
    return pending;
  }
  async function resolveDesktopSource(displayId) {
    // Display events invalidate these IDs. Re-enumerating on a timer can stall the first frame.
    const deadline = performance.now() + 1700;
    do {
      const cached = cachedDesktopSources?.find((item) => item.display_id === displayId);
      if (cached && findDisplay(displayId)) return cached;
      const revision = desktopSourcesRevision;
      const sources = await refreshDesktopSources();
      const source = sources.find((item) => item.display_id === displayId);
      if (source && revision === desktopSourcesRevision) return source;
      if (revision === desktopSourcesRevision ||
          !findDisplay(displayId) || performance.now() >= deadline) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    } while (performance.now() < deadline);
  }
  app.on('uu-invalidate-desktop-sources', (rewarm) => invalidateDesktopSources(rewarm === true));
  if (!process.env.UU_QA_DIR) void refreshDesktopSources();
  win.webContents.session.setDisplayMediaRequestHandler(async (request, callback) => {
    const session = active;
    const grant = session?.captureRequest;
    if (!canShareScreen(session) ||
        request.frame !== win.webContents.mainFrame || request.frame.url !== DISPLAY_URI ||
        !grant || grant.started || grant.expires <= performance.now()) return callback({});
    grant.started = true;
    let source;
    try {
      source = await resolveDesktopSource(grant.display);
    } catch { /* The approved source may have disappeared. */ }
    if (session.captureRequest !== grant) return callback({});
    session.captureRequest = undefined;
    if (!source || !canShareScreen(session) || !findDisplay(grant.display) || grant.expires <= performance.now()) return callback({});
    if (grant.preview && (privacyScreen || session.restartPending || grant.generation !== (session.appRouteGeneration || 0) ||
        grant.display === session.screen)) return callback({});
    const mainDisplay = grant.display === session.screen;
    if (grant.preview) {
      revokePreviewInput(session, false, true, grant.display);
      session.previewCaptureGrant = grant;
    }
    if (!grant.preview && !mainDisplay) {
      revokePreviewInput(session);
      session.switchCapture = grant;
    }
    const allowLoopback = !grant.preview && mainDisplay && session.audioRequested && request.audioRequested;
    if (allowLoopback) session.audioCaptureGranted = true;
    callback({ video: source, ...(allowLoopback ? { audio: 'loopback' } : {}) });
  });
  win.on('close', (event) => {
    if (!quitting && clientLocked()) {
      event.preventDefault();
      if (tray && !clientLockPrompt) win.hide();
      return;
    }
    if (!quitting && miniWindow?.session === active && miniWindow) {
      event.preventDefault();
      closeSession('已关闭小窗并结束远程会话。', true);
      return;
    }
    if (!quitting && !stopping && profile?.minimizeToTray !== false && tray) {
      event.preventDefault();
      win.hide();
    }
  });
  win.loadFile(path.join(__dirname, 'index.html'));
}

function pauseHosting(message) {
  stopDesktopStandby();
  clearDeviceLogins();
  hostingPaused = true;
  finishClientLockPrompt(clientLockPrompt);
  hostCode = undefined;
  closeSession(message, true);
  if (activeFileSession) closeFileSession(message, true);
  announce('pin-cleared');
  announce('display-change');
}

function onWindowsLocked() {
  stopDesktopStandby();
  clearDeviceLogins();
  windowsSessionLocked = true;
  const session = active;
  if (privacyScreen || profile?.keepSessionOnLock === false || session?.role !== 'host' || !session.established ||
      session.fileOnly || session.tcpOnly) {
    pauseHosting('Windows 已锁定，会话已断开。');
    updatePowerSaveBlocker();
    return;
  }
  hostingPaused = true;
  session.secureDesktop = true;
  stopSessionHdrMedia(session, true);
  hostCode = undefined;
  hostRecovery = undefined;
  finishClientLockPrompt(clientLockPrompt);
  stopInput();
  stopClipboardWatcher();
  clipboardImages.cancel(session.id);
  clearSessionAppsRoute(session);
  closeTcpMapping(session, true);
  closeDiskMount(session, true);
  stopHostGamepad(session);
  releaseHostOutputMute(session);
  closeHostInk(session, true);
  revokePreviewInput(session, true);
  session.remoteFolderRouteVerified = false;
  closeRemoteFolderScope(session);
  closeHostDropWindow();
  void transfers.close(session.id).catch(() => {});
  if (activeFileSession) closeFileSession('Windows 已锁定，独立文件会话已断开。', true);
  announce('pin-cleared');
  announce('secure-desktop-state', { id: session.id, locked: true });
  updatePowerSaveBlocker();
  announce('display-change');
}

async function resumeHosting(locked) {
  windowsSessionLocked = hostingPaused = locked;
  if (!locked) app.emit('uu-invalidate-desktop-sources', true);
  const session = active;
  if (!locked && session?.secureDesktop) {
    session.secureDesktop = false;
    if (await applyDefaultPrivacy(session) && active === session && !windowsSessionLocked) {
      startClipboardWatcher(session);
      announce('secure-desktop-state', { id: session.id, locked: false,
        privacyActive: privacyScreen?.session === session && privacyScreen.enabled });
    }
  }
  updatePowerSaveBlocker();
  announce('display-change');
  refreshDesktopStandby();
  if (!locked) restoreStartupAdminMouse();
}

if (process.platform !== 'win32') app.exit(1);
// This process serves one packaged page. Private interface candidates are
// released through signaling only after the peer authenticates the session.
const disabledFeatures = app.commandLine.getSwitchValue('disable-features').split(',').filter(Boolean);
if (!disabledFeatures.includes('WebRtcHideLocalIpsWithMdns')) {
  app.commandLine.appendSwitch('disable-features', [...disabledFeatures, 'WebRtcHideLocalIpsWithMdns'].join(','));
}
// Apply verified low-latency, BWE probing, and zero-playout-delay WebRTC trials
// while preserving any caller-supplied --force-fieldtrials overrides.
const fieldTrials = app.commandLine.getSwitchValue('force-fieldtrials');
const mergedFieldTrials = mergeWebRtcFieldTrials(fieldTrials);
if (mergedFieldTrials !== fieldTrials) {
  app.commandLine.appendSwitch('force-fieldtrials', mergedFieldTrials);
}
if (process.env.UU_REMOTE_PROFILE_DIR && !app.isPackaged) app.setPath('userData', path.resolve(process.env.UU_REMOTE_PROFILE_DIR));
const startupShortcut = pendingDeviceShortcut ? shortcutArgument(pendingDeviceShortcut) : undefined;
if (!app.requestSingleInstanceLock(startupShortcut ? { shortcut: startupShortcut } : undefined)) app.exit(0);
app.on('second-instance', (_event, _argv, _workingDirectory, additionalData) => {
  const descriptor = deviceShortcutsSupported && parseShortcutArguments([additionalData?.shortcut]);
  if (descriptor) {
    pendingDeviceShortcut = descriptor;
    announce('device-shortcut');
  }
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
});
app.whenReady().then(() => {
  if (app.isPackaged) {
    void cleanupUpdate(path.dirname(process.execPath)).catch(() => {});
    if (process.env.OWN_REMOTE_UPDATE_FAILED === '1') {
      delete process.env.OWN_REMOTE_UPDATE_FAILED;
      dialog.showErrorBox('更新失败', '已恢复原版本。请关闭占用程序文件的进程并确认安装目录可写，再重试更新。');
    }
  }
  loadProfile();
  protocol.handle(remoteMediaScheme, remoteMedia.serve);
  clientLock.start();
  restoreStartupHosting();
  windowsSessionLocked = hostingPaused = powerMonitor.getSystemIdleState(1) === 'locked';
  const encoder = app.getGPUInfo('complete').then(({ gpuDevice }) =>
    encoderCache(app.getPath('userData'), gpuDevice, process.versions.chrome)).catch(() => undefined);
  bindIpc(encoder);
  registerBossShortcut();
  createWindow();
  // Start loading the renderer before synchronizing the service, still before processing any IPC.
  try { syncBootProfile(profile); }
  catch (error) { dialog.showErrorBox('开机被控不可用', error.message); }
  if (deviceShortcutsSupported) {
    const cli = path.join(path.dirname(process.execPath), 'uu-remote-cli.exe');
    if (fs.existsSync(cli)) stopCliBridge = startCliBridge(cli, dispatchCli);
  }
  ensureTray();
  updatePowerSaveBlocker();
  screen.on('display-removed', (_event, display) => {
    const removedId = String(display.id);
    if (active?.previewCaptureGrant?.display === removedId) active.previewCaptureGrant = undefined;
    if (active?.captureRequest?.preview && active.captureRequest.display === removedId) active.captureRequest = undefined;
    if (active?.previewCaptures?.has(removedId) || active?.previewCapture?.display === removedId) {
      revokePreviewInput(active, true, true, removedId);
    }
    if (miniWindow) leaveSessionMini(active, true);
    if (removedId === selectedDisplay && !findDisplay(removedId) && !privacyScreen &&
        !active?.virtualTopologyChanging && superScreenSlot === null) {
      allowHosting = false;
      selectedDisplay = undefined;
      hostCode = undefined;
      closeSession('已选显示器断开，已关闭共享。', true);
      announce('pin-cleared');
      announce('hosting-stopped');
    }
    announce('display-change');
    app.emit('uu-invalidate-desktop-sources', true);
  });
  screen.on('display-added', () => {
    announce('display-change');
    app.emit('uu-invalidate-desktop-sources', true);
  });
  screen.on('display-metrics-changed', (_event, display, changedMetrics) => {
    const displayId = String(display.id);
    if (active?.hostInk?.display === displayId) closeHostInk(active, true);
    if (active?.previewInputs?.has(displayId) || active?.previewInput?.display === displayId) {
      revokePreviewInput(active, false, true, displayId);
    }
    if (active?.role === 'host' && active.screen === displayId &&
        changedMetrics.some((metric) => metric !== 'workArea') && !active.virtualTopologyChanging &&
        !acceptModeMetrics(active, display, changedMetrics)) {
      closeSession('显示配置改变，屏幕共享已结束。', true);
    }
    announce('display-change');
    app.emit('uu-invalidate-desktop-sources', true);
  });
  app.on('uu-invalidate-desktop-sources', () => {
    stopDesktopStandby();
    refreshDesktopStandby();
  });
  powerMonitor.on('lock-screen', onWindowsLocked);
  powerMonitor.on('suspend', () => { pauseHosting('Windows 已暂停，会话已断开。'); updatePowerSaveBlocker(); });
  powerMonitor.on('unlock-screen', () => resumeHosting(false));
  powerMonitor.on('resume', () => resumeHosting(powerMonitor.getSystemIdleState(1) === 'locked'));
  restoreStartupAdminMouse();
  connect();
}).catch((error) => {
  dialog.showErrorBox('无法启动远程桌面', error.message);
  app.exit(1);
});

app.on('before-quit', (event) => {
  if (!quitting && clientLocked()) {
    event.preventDefault();
    announce('notice', { message: '请先解锁客户端再退出。' });
    return;
  }
  quitting = true;
  stopping = true;
  stopDesktopStandby();
  finishCliDeviceQuery(null);
  stopCliBridge?.();
  clearTimeout(reconnect);
  finishClientLockPrompt(clientLockPrompt);
  if (powerBlockerId !== null) {
    try { if (powerSaveBlocker.isStarted(powerBlockerId)) powerSaveBlocker.stop(powerBlockerId); } catch {}
    powerBlockerId = null;
  }
  closeSession('本机正在退出。', true);
  stopStartupAdminMouse();
  closeFileSession('本机正在退出。', true);
  closeHostDropWindow();
  if (bossShortcutAccelerator) {
    try { globalShortcut.unregister(bossShortcutAccelerator); } catch {}
    bossShortcutAccelerator = null;
  }
  stopHostGamepad();
  virtualDisplayGuardian?.stop();
  ws?.close();
});

app.on('window-all-closed', () => {
  if (quitting || !tray) app.quit();
});
