'use strict';

const { execFile, spawn } = require('node:child_process');

const validHz = new Set([30, 60, 90, 120, 144]);
const maxSlots = 4;
const maxUserVirtualMonitors = 3;
const maxTotalMonitors = 5;

function canAddVirtualMonitor({ totalDisplays, activeVirtualCount, maxVirtual = maxUserVirtualMonitors, maxTotal = maxTotalMonitors } = {}) {
  if (!Number.isInteger(totalDisplays) || totalDisplays < 0 ||
      !Number.isInteger(activeVirtualCount) || activeVirtualCount < 0) return false;
  return activeVirtualCount < maxVirtual && totalDisplays < maxTotal;
}

function validVirtualMonitorSpec(spec) {
  if (!spec || typeof spec !== 'object') return null;
  const slot = spec.slot === undefined ? 0 : Number(spec.slot);
  const width = Number(spec.width);
  const height = Number(spec.height);
  const hz = spec.hz === undefined ? 60 : Number(spec.hz);
  if (!Number.isInteger(slot) || slot < 0 || slot >= maxSlots) return null;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 640 || width > 3840 ||
      height < 480 || height > 3840 || width % 2 !== 0 || height % 2 !== 0 || width * height > 3840 * 2160) return null;
  if (!validHz.has(hz)) return null;
  return { slot, width, height, hz };
}

function probeVirtualDisplayDriver(helperPath) {
  if (process.env.UU_QA_DIR) {
    return Promise.resolve({ driverInstalled: true, maxSlots, superTakeover: false, monitors: [] });
  }
  return new Promise((resolve) => {
    execFile(helperPath, ['--virtual-display-probe'], { windowsHide: true, timeout: 3000 }, (error, stdout) => {
      if (error || !stdout) return resolve({ driverInstalled: false, maxSlots, superTakeover: false, monitors: [] });
      try {
        const parsed = JSON.parse(stdout.trim());
        resolve({
          driverInstalled: parsed.driverInstalled === true,
          maxSlots: Number.isInteger(parsed.maxSlots) ? parsed.maxSlots : maxSlots,
          superTakeover: parsed.superTakeover === true,
          monitors: Array.isArray(parsed.monitors) ? parsed.monitors : []
        });
      } catch {
        resolve({ driverInstalled: false, maxSlots, superTakeover: false, monitors: [] });
      }
    });
  });
}

function openVirtualDisplayGuardian(helperPath, privacy = false, elevate = false) {
  if (process.env.UU_QA_DIR) {
    const monitors = new Map();
    let superTakeover = false;
    const state = () => ({ driverInstalled: true, maxSlots, superTakeover, monitors: [...monitors.values()] });
    return {
      query: async () => ({ ok: true, state: state() }),
      create: async (slot, width, height, hz) => {
        monitors.set(slot, { slot, width, height, hz });
        return { ok: true, state: state() };
      },
      remove: async (slot) => {
        monitors.delete(slot);
        return { ok: true, state: state() };
      },
      superEnter: async (slot, width, height, hz, takeover) => {
        monitors.set(slot, { slot, width, height, hz });
        superTakeover = Boolean(takeover);
        return { ok: true, state: state() };
      },
      superExit: async (slot) => {
        superTakeover = false;
        monitors.delete(slot);
        return { ok: true, state: state() };
      },
      keep: async () => ({ ok: true }),
      stop: () => { monitors.clear(); superTakeover = false; },
      closed: Promise.resolve(0)
    };
  }

  const mode = elevate ? '--privacy-display-bridge' : privacy ? '--privacy-display' : '--virtual-display';
  const child = spawn(helperPath, [mode], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached: true });
  let stopped = false;
  let buffer = '';
  let queue = Promise.resolve();
  let pending;

  function finish(value) {
    if (!pending) return;
    const { resolve, timer } = pending;
    pending = undefined;
    clearTimeout(timer);
    resolve(value);
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    finish(null);
    if (child.stdin.writable) child.stdin.end();
  }

  child.on('error', stop);
  child.stdin.on('error', stop);
  child.stdout.on('error', stop);
  const closed = new Promise((resolve) => child.once('close', (code) => { stop(); resolve(code); }));
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    if (stopped) return;
    buffer += chunk;
    if (buffer.length > 8192) return stop();
    const newline = buffer.indexOf('\n');
    if (newline < 0) return;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    try { finish(JSON.parse(line)); }
    catch { stop(); }
  });

  function send(line, timeout = 6000) {
    const run = queue.then(() => {
      if (stopped || !child.stdin.writable) return null;
      return new Promise((resolve) => {
        pending = { resolve, timer: setTimeout(() => { finish(null); stop(); }, timeout) };
        child.stdin.write(line + '\n');
      });
    });
    queue = run.catch(() => null);
    return run;
  }

  return {
    query: (timeout) => send('query', timeout),
    preparePrivacy: (width, height) => send(`privacy-prepare ${width} ${height}`, 12_000),
    isolatePrivacy: () => send('privacy-isolate', 12_000),
    restorePrivacy: () => send('privacy-restore', 10_000),
    create: (slot, width, height, hz, extend = true) => send(`create ${slot} ${width} ${height} ${hz} ${extend ? 1 : 0}`),
    remove: (slot) => send(`remove ${slot}`),
    superEnter: (slot, width, height, hz, takeover) => send(`super-enter ${slot} ${width} ${height} ${hz} ${takeover ? 1 : 0}`, 12_000),
    superExit: (slot) => send(`super-exit ${slot}`, 10_000),
    keep: () => send('keep'),
    stop,
    closed
  };
}

module.exports = { validVirtualMonitorSpec, canAddVirtualMonitor, maxUserVirtualMonitors, maxTotalMonitors,
  probeVirtualDisplayDriver, openVirtualDisplayGuardian };
