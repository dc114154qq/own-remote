'use strict';

const { spawn } = require('node:child_process');

function isDisplayModeSize(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height)) return false;
  const shorter = Math.min(width, height);
  const longer = Math.max(width, height);
  return shorter >= 480 && shorter <= 4320 && longer >= 640 && longer <= 7680;
}

function screenModeCatalog(value) {
  if (!value || !isDisplayModeSize(value.current?.width, value.current?.height) ||
      (value.original !== null && !isDisplayModeSize(value.original?.width, value.original?.height)) ||
      !Array.isArray(value.modes) || !value.modes.length || value.modes.length > 32) return null;
  const modes = [];
  const sizes = new Set();
  const key = (mode) => `${mode.width}x${mode.height}`;
  for (const mode of value.modes) {
    if (!isDisplayModeSize(mode?.width, mode?.height) || sizes.has(key(mode))) return null;
    sizes.add(key(mode));
    modes.push({ width: mode.width, height: mode.height });
  }
  if (!sizes.has(key(value.current)) || (value.original && !sizes.has(key(value.original)))) return null;
  const { width, height } = value.current;
  const original = value.original ? { width: value.original.width, height: value.original.height } : null;
  return { current: { width, height }, original, modes };
}

function openDisplayModeGuardian(helperPath, bounds) {
  const { x, y, width, height } = bounds;
  if (!Number.isInteger(x) || !Number.isInteger(y) || Math.abs(x) > 65536 || Math.abs(y) > 65536 ||
      !isDisplayModeSize(width, height)) return null;
  const child = spawn(helperPath, ['--display-modes'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, detached: true });
  let stopped = false;
  let pending;
  let output = '';

  function finish(value) {
    if (!pending) return;
    const { resolve, timeout } = pending;
    pending = undefined;
    clearTimeout(timeout);
    resolve(value);
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    finish(undefined);
    // EOF lets the detached helper finish restoring the original mode even after this process exits.
    if (child.stdin.writable) child.stdin.end();
  }

  child.on('error', stop);
  child.stdin.on('error', stop);
  child.stdout.on('error', stop);
  const closed = new Promise((resolve) => child.once('close', (status) => { stop(); resolve(status); }));
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    if (stopped) return;
    output += chunk;
    if (output.length > 4096) return stop();
    if (!output.endsWith('\n')) return;
    let reply;
    try { reply = JSON.parse(output); } catch { return stop(); }
    output = '';
    finish(reply);
  });

  function command(line) {
    if (stopped || !child.stdin.writable || pending) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      pending = { timeout: setTimeout(stop, 5000), resolve };
      child.stdin.write(`${line}\n`);
    });
  }

  child.stdin.write(`${x} ${y} ${width} ${height}\n`);
  return {
    async catalog() { return screenModeCatalog(await command('catalog')); },
    async prepare(w, h) { return isDisplayModeSize(w, h) && await command(`prepare ${w} ${h}`) === true; },
    async commit() {
      const reply = await command('commit');
      return reply === null ? null : screenModeCatalog(reply) || undefined;
    },
    stop, closed
  };
}

module.exports = { isDisplayModeSize, screenModeCatalog, openDisplayModeGuardian };
