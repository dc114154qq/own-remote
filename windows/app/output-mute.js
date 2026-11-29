'use strict';

const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

function openOutputMuteGuardian(helperPath) {
  if (process.env.UU_QA_DIR) return null;
  const child = spawn(helperPath, ['--output-mute'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached: true });
  let stopped = false;
  let status = 'unavailable';
  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const startup = setTimeout(stop, 3500);

  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimeout(startup);
    resolveReady(false);
    if (child.stdin.writable) child.stdin.end();
  }

  function keep() {
    if (stopped || !child.stdin.writable || child.stdin.writableLength > 0) {
      stop();
      return false;
    }
    child.stdin.write('keep\n');
    return true;
  }

  lines.on('line', (line) => {
    if (line === 'active' && !stopped) {
      clearTimeout(startup);
      status = 'active';
      resolveReady(true);
    } else if (['restored', 'device-change', 'local-change', 'unavailable', 'restore-failed'].includes(line)) status = line;
  });
  child.on('error', stop);
  child.stdin.on('error', stop);
  child.stdout.on('error', stop);
  const closed = new Promise((resolve) => child.once('close', () => {
    stop();
    lines.close();
    resolve(status === 'active' ? 'restore-failed' : status);
  }));
  child.stdin.write('start\n');
  return { ready, keep, stop, closed };
}

module.exports = { openOutputMuteGuardian };
