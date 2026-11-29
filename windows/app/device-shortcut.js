'use strict';

const fs = require('node:fs/promises');
const { COPYFILE_EXCL } = require('node:fs').constants;
const path = require('node:path');

const shortcutSwitch = '--uu-device-shortcut=';
const invalidFilename = /[<>:"/\\|?*\p{Cc}\p{Cf}]/u;

function canonicalPeer(peer) {
  return typeof peer === 'string' && /^[A-Za-z0-9_-]{43}$/.test(peer) &&
    Buffer.from(peer, 'base64url').toString('base64url') === peer;
}

function shortcutArgument({ peer, origin }) {
  return shortcutSwitch + peer + '.' + Buffer.from(origin, 'utf8').toString('base64url');
}

function parseShortcutArguments(args) {
  if (!Array.isArray(args) || args.length > 64) return null;
  const values = args.filter((arg) => typeof arg === 'string' && arg.startsWith(shortcutSwitch));
  if (values.length !== 1 || values[0].length > 580) return null;
  const [peer, encodedOrigin, extra] = values[0].slice(shortcutSwitch.length).split('.');
  if (extra !== undefined || !canonicalPeer(peer) || !encodedOrigin || !/^[A-Za-z0-9_-]+$/.test(encodedOrigin)) return null;
  const origin = Buffer.from(encodedOrigin, 'base64url').toString('utf8');
  try {
    const url = new URL(origin);
    const descriptor = { peer, origin };
    if (url.origin === origin && (url.protocol === 'https:' || url.protocol === 'http:') && shortcutArgument(descriptor) === values[0]) {
      return descriptor;
    }
  } catch { /* Invalid origins never reach the connection flow. */ }
  return null;
}

function shortcutFilename(name) {
  const label = typeof name === 'string' ? name.slice(0, 64)
    .replace(/[<>:"/\\|?*\p{Cc}\p{Cf}]/gu, ' ').trim().replace(/[. ]+$/, '') : '';
  return (label ? `UU 远程 - ${label}` : 'UU 远程') + '.lnk';
}

async function writeDeviceShortcut(filename, target, descriptor, writeShortcutLink) {
  if (!path.isAbsolute(filename) || path.extname(filename).toLowerCase() !== '.lnk' || invalidFilename.test(path.basename(filename))) {
    throw Error('请选择扩展名为 .lnk 的快捷方式文件。');
  }
  const staging = await fs.mkdtemp(path.join(path.dirname(filename), '.uu-shortcut-'));
  const link = path.join(staging, 'device.lnk');
  try {
    if (!writeShortcutLink(link, 'create', { target, cwd: path.dirname(target), args: shortcutArgument(descriptor) })) {
      throw Error('无法创建 Windows 快捷方式。');
    }
    try {
      await fs.copyFile(link, filename, COPYFILE_EXCL);
    } catch (error) {
      if (error.code === 'EEXIST') throw Error('此文件已存在，请为快捷方式选择其他名称。');
      throw error;
    }
    return true;
  } finally {
    await fs.unlink(link).catch(() => {});
    await fs.rmdir(staging).catch(() => {});
  }
}

module.exports = { canonicalPeer, parseShortcutArguments, shortcutArgument, shortcutFilename, writeDeviceShortcut };
