'use strict';

const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { win32: windowsPath } = require('node:path');

const HOST_APPS_LIMIT = 16;
const APP_ID = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const SHA256 = /^[a-f0-9]{64}$/;

function isHostAppId(value) {
  return typeof value === 'string' && APP_ID.test(value);
}

function isExecutablePath(value) {
  return typeof value === 'string' && value.length <= 259 && /^[A-Za-z]:\\/.test(value) &&
    windowsPath.normalize(value) === value && /^\.exe$/i.test(windowsPath.extname(value)) &&
    value.slice(3).split('\\').every((part) => part && !/[<>:"/|?*\p{Cc}\p{Cs}]/u.test(part) && !/[. ]$/.test(part));
}

function appLabel(filename) {
  const name = windowsPath.basename(filename).slice(0, -4).replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, '').trim();
  return name.slice(0, 64).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() || 'Windows 应用';
}

function hostApplications(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  return value.slice(0, HOST_APPS_LIMIT).filter((entry) => {
    if (!isHostAppId(entry?.id) || seen.has(entry.id) || !isExecutablePath(entry.filename) ||
        typeof entry.sha256 !== 'string' || !SHA256.test(entry.sha256)) return false;
    seen.add(entry.id);
    return true;
  });
}

function publicApplications(entries) {
  return entries.map(({ id, filename }) => ({ id, label: appLabel(filename) }));
}

function newHostApplication(filename, sha256) {
  return { id: randomBytes(16).toString('base64url'), filename, sha256 };
}

function prepareApplication(helperPath, filename, commit, signal) {
  if (!isExecutablePath(filename) || signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const helper = spawn(helperPath, ['--prepare-app'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    const cancel = () => helper.kill();
    const deadline = setTimeout(cancel, 12_000);
    signal?.addEventListener('abort', cancel, { once: true });
    let output = '';
    let result;
    helper.on('error', cancel);
    helper.stdin.on('error', cancel);
    helper.once('close', (status) => {
      clearTimeout(deadline);
      signal?.removeEventListener('abort', cancel);
      resolve(status === 0 && !signal?.aborted ? result || null : null);
    });
    helper.stdout.setEncoding('utf8');
    helper.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.length > 66) return cancel();
      if (result || !output.endsWith('\n')) return;
      const sha256 = output.replace(/\r?\n$/, '');
      if (!SHA256.test(sha256)) return cancel();
      const launched = !signal?.aborted && commit?.(sha256) === true;
      result = { sha256, launched };
      helper.stdin.end(launched ? 'go\n' : undefined);
    });
    helper.stdin.write(Buffer.from(filename, 'utf8').toString('base64') + '\n');
  });
}

module.exports = { HOST_APPS_LIMIT, isHostAppId, isExecutablePath, appLabel, hostApplications, publicApplications,
  newHostApplication, prepareApplication };
