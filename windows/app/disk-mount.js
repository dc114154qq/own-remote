'use strict';

const { execFile, spawn } = require('node:child_process');
const { createDiskMountProvider } = require('./disk-mount-provider');

const MAX_PACKET = 128 * 1024;
const VALID_LETTER = /^[D-Z]$/;

function probeDiskMount(helperPath) {
  if (process.env.UU_QA_DIR) {
    return Promise.resolve({ available: true, freeLetters: ['Z', 'Y', 'X', 'W'] });
  }
  return new Promise((resolve) => {
    execFile(helperPath, ['--disk-mount-probe'], { windowsHide: true, timeout: 3000 }, (error, stdout) => {
      if (error || !stdout) return resolve({ available: false, freeLetters: [] });
      try {
        const parsed = JSON.parse(stdout.trim());
        resolve({
          available: parsed.available === true,
          freeLetters: Array.isArray(parsed.freeLetters) ? parsed.freeLetters.filter((l) => VALID_LETTER.test(l)) : []
        });
      } catch {
        resolve({ available: false, freeLetters: [] });
      }
    });
  });
}

function openDiskMountGuardian(helperPath, { letter, readOnly, label, onRpc }) {
  if (process.env.UU_QA_DIR) {
    let stopped = false;
    return {
      ready: Promise.resolve({ ok: true, driveLetter: letter }),
      respond: () => {},
      keep: () => {},
      stop: () => { stopped = true; },
      closed: new Promise((resolve) => { const check = setInterval(() => { if (stopped) { clearInterval(check); resolve(0); } }, 100); })
    };
  }
  const labelB64 = Buffer.from(String(label || 'Own Remote Disk').slice(0, 31), 'utf8').toString('base64');
  const child = spawn(helperPath, ['--disk-mount', letter, readOnly ? 'ro' : 'rw', labelB64], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
    detached: true
  });
  let stopped = false;
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  const startup = setTimeout(() => { resolveReady({ ok: false, reason: '挂载超时' }); stop(); }, 6000);
  let buf = '';

  function writeLine(line) {
    if (stopped || !child.stdin.writable) return false;
    child.stdin.write(line + '\n');
    return true;
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(startup);
    resolveReady({ ok: false, reason: '挂载已停止' });
    if (child.stdin.writable) child.stdin.end('unmount\n');
  }

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/, '');
      buf = buf.slice(idx + 1);
      if (line.startsWith('mounted|')) {
        clearTimeout(startup);
        resolveReady({ ok: true, driveLetter: letter });
      } else if (line === 'unavailable') {
        clearTimeout(startup);
        resolveReady({ ok: false, reason: '未检测到 Dokan2 虚拟磁盘驱动' });
        stop();
      } else if (line.startsWith('req|')) {
        const sep = line.indexOf('|', 4);
        if (sep > 4) {
          const id = Number(line.slice(4, sep));
          try {
            const parsed = JSON.parse(line.slice(sep + 1));
            if (Number.isSafeInteger(id) && parsed && typeof parsed.op === 'string') {
              onRpc(id, parsed.op, parsed.params || {});
            }
          } catch {}
        }
      }
    }
  });
  child.on('error', stop);
  child.stdin.on('error', stop);
  child.stdout.on('error', stop);
  const closed = new Promise((resolve) => child.once('close', (code) => { stop(); resolve(code); }));

  return {
    ready,
    respond: (id, payload) => writeLine(`resp|${id}|${JSON.stringify(payload)}`),
    keep: () => writeLine('keep'),
    stop,
    closed
  };
}

function createDiskMountSession({ role, allowed, helperPath, onApproveMount, send, changed, failed }) {
  let closed = false;
  let provider = null;
  let guardian = null;
  let keepTimer = null;
  let activeMount = null; // { label, readOnly, driveLetter, rootPath? }
  let pendingOffer = null;

  function state() {
    return {
      role,
      mounted: Boolean(activeMount),
      pending: Boolean(pendingOffer),
      mount: activeMount ? { label: activeMount.label, readOnly: activeMount.readOnly, driveLetter: activeMount.driveLetter } : null
    };
  }

  function clearMount(notifyPeer = false) {
    clearInterval(keepTimer);
    keepTimer = null;
    if (guardian) {
      const g = guardian;
      guardian = null;
      g.stop();
    }
    if (provider) {
      const p = provider;
      provider = null;
      p.close();
    }
    const had = Boolean(activeMount || pendingOffer);
    activeMount = null;
    pendingOffer = null;
    if (notifyPeer && !closed && allowed()) {
      try { send(JSON.stringify({ type: 'unmount' })); } catch {}
    }
    if (had) changed();
  }

  async function startMount({ rootPath, readOnly = true, driveLetter = '' }) {
    if (closed || role !== 'controller' || !allowed()) throw Error('当前会话无法挂载本地目录。');
    clearMount(true);
    const nextProvider = createDiskMountProvider({ rootPath, readOnly: readOnly !== false });
    provider = nextProvider;
    const requestedLetter = VALID_LETTER.test(String(driveLetter).toUpperCase()) ? String(driveLetter).toUpperCase() : '';
    pendingOffer = { label: nextProvider.label, readOnly: nextProvider.readOnly, driveLetter: requestedLetter };
    changed();
    send(JSON.stringify({
      type: 'mount-offer',
      label: nextProvider.label,
      readOnly: nextProvider.readOnly,
      driveLetter: requestedLetter
    }));
    return state();
  }

  async function handleHostOffer(msg) {
    if (closed || role !== 'host' || !allowed()) return;
    clearMount(false);
    const label = typeof msg.label === 'string' && msg.label.trim() ? msg.label.trim().slice(0, 31) : 'RemoteDisk';
    const readOnly = msg.readOnly !== false;
    const requestedLetter = VALID_LETTER.test(String(msg.driveLetter || '').toUpperCase()) ? String(msg.driveLetter).toUpperCase() : '';
    const probe = await probeDiskMount(helperPath);
    if (!probe.available || !probe.freeLetters.length) {
      send(JSON.stringify({ type: 'mount-ready', ok: false, reason: probe.available ? '没有空闲盘符可用' : '被控电脑未安装 Dokan2 驱动' }));
      return;
    }
    const chosenLetter = requestedLetter && probe.freeLetters.includes(requestedLetter) ? requestedLetter : probe.freeLetters[0];
    const approved = await onApproveMount({ label, readOnly, driveLetter: chosenLetter });
    if (!approved || closed || !allowed()) {
      send(JSON.stringify({ type: 'mount-ready', ok: false, reason: '被控电脑拒绝或取消了磁盘挂载' }));
      return;
    }
    const g = openDiskMountGuardian(helperPath, {
      letter: chosenLetter,
      readOnly,
      label,
      onRpc(id, op, params) {
        if (closed || guardian !== g || !allowed()) {
          g.respond(id, { error: 'EIO' });
          return;
        }
        send(JSON.stringify({ type: 'rpc-req', id, op, params }));
      }
    });
    guardian = g;
    void g.closed.then(() => {
      if (guardian === g) clearMount(true);
    });
    const res = await g.ready;
    if (!res?.ok || guardian !== g || closed || !allowed()) {
      clearMount(false);
      send(JSON.stringify({ type: 'mount-ready', ok: false, reason: res?.reason || '虚拟磁盘挂载失败' }));
      return;
    }
    activeMount = { label, readOnly, driveLetter: chosenLetter };
    keepTimer = setInterval(() => {
      if (closed || guardian !== g || !allowed()) clearMount(true);
      else g.keep();
    }, 1500);
    changed();
    send(JSON.stringify({ type: 'mount-ready', ok: true, driveLetter: chosenLetter, label, readOnly }));
  }

  function receive(packet) {
    if (closed || !allowed() || typeof packet !== 'string' || packet.length > MAX_PACKET) return false;
    let msg;
    try { msg = JSON.parse(packet); } catch { return false; }
    if (!msg || typeof msg.type !== 'string') return false;

    if (msg.type === 'unmount') {
      clearMount(false);
      return true;
    }
    if (role === 'host') {
      if (msg.type === 'mount-offer') {
        void handleHostOffer(msg).catch(() => send(JSON.stringify({ type: 'mount-ready', ok: false, reason: '挂载初始化失败' })));
        return true;
      }
      if (msg.type === 'rpc-res' && guardian && Number.isSafeInteger(msg.id)) {
        guardian.respond(msg.id, msg.error ? { error: msg.error } : { result: msg.result || {} });
        return true;
      }
      return false;
    }

    // Controller role
    if (msg.type === 'mount-ready') {
      if (!pendingOffer || !provider) return false;
      if (msg.ok === true && VALID_LETTER.test(String(msg.driveLetter || ''))) {
        activeMount = {
          label: pendingOffer.label,
          readOnly: pendingOffer.readOnly,
          driveLetter: msg.driveLetter
        };
        pendingOffer = null;
        changed();
      } else {
        const reason = typeof msg.reason === 'string' ? msg.reason : '被控端未能挂载磁盘';
        clearMount(false);
        failed(reason);
      }
      return true;
    }
    if (msg.type === 'rpc-req' && provider && Number.isSafeInteger(msg.id) && typeof msg.op === 'string') {
      const outcome = provider.handle(msg.op, msg.params || {});
      send(JSON.stringify({ type: 'rpc-res', id: msg.id, ...(outcome.error ? { error: outcome.error } : { result: outcome.result }) }));
      return true;
    }
    return false;
  }

  return {
    state,
    startMount,
    unmount: () => clearMount(true),
    receive,
    refresh() {
      if (!allowed()) clearMount(false);
    },
    close() {
      if (closed) return;
      closed = true;
      clearMount(false);
    }
  };
}

module.exports = { probeDiskMount, createDiskMountSession };
