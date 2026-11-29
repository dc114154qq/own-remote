'use strict';

const { execFile, spawn } = require('node:child_process');

function probeGamepadDriver(helperPath) {
  if (process.env.UU_QA_DIR) return Promise.resolve({ driverInstalled: true });
  return new Promise((resolve) => {
    execFile(helperPath, ['--gamepad-probe'], { windowsHide: true, timeout: 2500 }, (error, stdout) => {
      if (error || !stdout) return resolve({ driverInstalled: false });
      try {
        resolve({ driverInstalled: JSON.parse(stdout.trim()).driverInstalled === true });
      } catch {
        resolve({ driverInstalled: false });
      }
    });
  });
}

function parseGamepadFrame(buffer) {
  if (!(buffer instanceof Uint8Array) || buffer.byteLength !== 18) return null;
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  return {
    seq: view.getUint32(0, true),
    slot: view.getUint8(4),
    flags: view.getUint8(5),
    buttons: view.getUint16(6, true),
    lt: view.getUint8(8),
    rt: view.getUint8(9),
    lx: view.getInt16(10, true),
    ly: view.getInt16(12, true),
    rx: view.getInt16(14, true),
    ry: view.getInt16(16, true)
  };
}

function isNewGamepadSequence(next, previous) {
  if (!Number.isInteger(next) || next < 0 || next > 0xffffffff) return false;
  if (previous === null) return true;
  const distance = (next - previous) >>> 0;
  return distance > 0 && distance < 0x80000000;
}

function openGamepadGuardian(helperPath) {
  if (process.env.UU_QA_DIR) {
    return {
      ready: Promise.resolve(true),
      submit: () => true,
      release: () => true,
      keep: () => true,
      stop: () => {},
      closed: Promise.resolve(0)
    };
  }
  const child = spawn(helperPath, ['--gamepad'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached: true });
  let stopped = false;
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  const startup = setTimeout(() => { resolveReady(false); stop(); }, 3500);

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(startup);
    resolveReady(false);
    if (child.stdin.writable) child.stdin.end('stop\n');
  }

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    if (chunk.includes('ready')) {
      clearTimeout(startup);
      resolveReady(true);
    } else if (chunk.includes('unavailable')) {
      clearTimeout(startup);
      resolveReady(false);
      stop();
    }
  });
  child.on('error', stop);
  child.stdin.on('error', stop);
  child.stdout.on('error', stop);
  const closed = new Promise((resolve) => child.once('close', (code) => { stop(); resolve(code); }));

  function writeLine(line) {
    if (stopped || !child.stdin.writable || child.stdin.writableLength > 8192) return false;
    child.stdin.write(line + '\n');
    return true;
  }

  return {
    ready,
    submit({ buttons, lt, rt, lx, ly, rx, ry }) {
      return writeLine(`pad|${buttons}|${lt}|${rt}|${lx}|${ly}|${rx}|${ry}`);
    },
    release: () => writeLine('release'),
    keep: () => writeLine('keep'),
    stop,
    closed
  };
}

module.exports = { probeGamepadDriver, parseGamepadFrame, isNewGamepadSequence, openGamepadGuardian };
