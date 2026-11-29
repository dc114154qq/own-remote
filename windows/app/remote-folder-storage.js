'use strict';

const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { validFolderComponent } = require('./folder-manifest');
const { sameIdentity, sameFile, metadata } = require('./folder-storage');

const folderToken = /^[a-f0-9]{32}$/;
const serialNumber = /^(?:0|[1-9]\d{0,24})$/;
const extensions = {
  photos: new Set(['.avif', '.bmp', '.gif', '.heic', '.heif', '.ico', '.jpeg', '.jpg', '.jxl', '.png', '.tif', '.tiff', '.webp']),
  videos: new Set(['.3gp', '.avi', '.m4v', '.mkv', '.mov', '.mp4', '.mpeg', '.mpg', '.mts', '.ts', '.webm', '.wmv'])
};
const pageSize = 60;
const maxDirectoryEntries = 3_000;
const maxTokens = 9_000;
const maxCachedDirectories = 30;
const maxDepth = 16;
const maxFileBytes = 64n * 1024n ** 3n;
const filters = new Set(['all', 'photos', 'videos']);

function validComponent(value) {
  return validFolderComponent(value) && !/[\p{Cf}]/u.test(value) && !/^(?:com0|lpt0)(?:\.|$)/i.test(value);
}

function validLocalPath(filename) {
  return typeof filename === 'string' && /^[a-z]:\\/i.test(filename) && filename.length <= 259 &&
    filename.slice(3).split('\\').every(validComponent);
}

function samePath(left, right) {
  return left.toLowerCase() === right.toLowerCase();
}

function readRemoteFolderConfig(value) {
  if (!value || !validLocalPath(value.path) || typeof value.dev !== 'string' || typeof value.ino !== 'string' ||
      !serialNumber.test(value.dev) || !serialNumber.test(value.ino)) return null;
  return { path: value.path, dev: value.dev, ino: value.ino };
}

function publicRemoteFolderConfig(value) {
  const config = readRemoteFolderConfig(value);
  return config ? { configured: true, label: path.basename(config.path) } : { configured: false, label: '' };
}

function acquireLocalPath(helper, filename, directory, signal, entries) {
  if (!validLocalPath(filename) || signal?.aborted) return Promise.reject(Error('无法验证共享目录路径。'));
  return new Promise((resolve, reject) => {
    const child = spawn(helper, ['--remote-folder-probe'], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], signal
    });
    let output = '';
    let opened = false;
    let alive = true;
    let closing = false;
    const timer = setTimeout(failed, 3000);
    function failed() {
      clearTimeout(timer);
      if (alive) child.kill();
      alive = false;
      if (!opened) reject(Error('无法验证共享目录路径。'));
    }
    child.on('error', failed);
    child.on('exit', failed);
    child.stdin.on('error', failed);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const received = output.trim();
      const valid = entries ? /^ready\|[01]*$/.test(received) && received.length === entries.length + 6 : received === 'ready';
      if (output.length > 82 || (output.includes('\n') && !valid) || !alive || signal?.aborted) {
        failed();
      } else if (!opened && output.includes('\n')) {
        opened = true;
        clearTimeout(timer);
        resolve({
          entries: entries && received.slice(6),
          valid: () => alive && !signal?.aborted,
          close: () => {
            if (!alive || closing) return;
            closing = true;
            child.stdin.end('done\n');
          }
        });
      }
    });
    const request = [directory ? 'D' : 'F', Buffer.from(filename).toString('base64')];
    if (entries) {
      request.push('check');
      for (const { kind, name } of entries) request.push((kind === 'directory' ? 'D' : 'F') + Buffer.from(name).toString('base64'));
    }
    child.stdin.write(request.join('|') + '\n');
  });
}

async function withStablePath(helper, filename, directory, signal, operation) {
  const lease = await acquireLocalPath(helper, filename, directory, signal);
  try {
    signal?.throwIfAborted();
    const result = await operation(lease);
    if (!lease.valid()) throw Error('共享目录操作已结束。');
    return result;
  } finally {
    lease.close();
  }
}

async function verifyRemoteFolder(helper, filename, signal) {
  return withStablePath(helper, filename, true, signal, async () => {
    const canonical = await fs.realpath(filename);
    if (!validLocalPath(canonical) || !samePath(canonical, filename)) throw Error('请选择本地磁盘上的普通目录。');
    const stat = await fs.lstat(canonical, metadata);
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino === 0n) throw Error('无法验证所选目录身份。');
    return { path: canonical, dev: String(stat.dev), ino: String(stat.ino) };
  });
}

function createRemoteFolderBrowser(config, helper, signal) {
  const records = new Map();
  const listed = new Map();
  const root = { filename: config.path, depth: 0, parents: [], kind: 'directory' };
  let totalEntries = 0;

  function discardSnapshot(id) {
    const snapshot = listed.get(id);
    if (!snapshot) return;
    listed.delete(id);
    totalEntries -= snapshot.length;
    for (const item of snapshot) {
      records.delete(item.id);
      if (item.kind === 'directory') discardSnapshot(item.id);
    }
  }

  async function verifyParents(record) {
    const stat = await fs.lstat(config.path, metadata);
    if (stat.isSymbolicLink() || !stat.isDirectory() || String(stat.dev) !== config.dev || String(stat.ino) !== config.ino ||
        !samePath(await fs.realpath(config.path), config.path)) throw Error('共享目录已发生变化。');
    for (const parent of record.parents) {
      const current = await fs.lstat(parent.filename, metadata);
      if (!current.isDirectory() || current.isSymbolicLink() || !sameIdentity(current, parent.stat) ||
          !samePath(await fs.realpath(parent.filename), parent.filename)) throw Error('共享目录已发生变化。');
    }
  }

  async function readDirectory(record) {
    return withStablePath(helper, record.filename, true, signal, async () => {
      await verifyParents(record);
      const stat = await fs.lstat(record.filename, metadata);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (record.stat && !sameIdentity(stat, record.stat))) {
        throw Error('共享目录已发生变化。');
      }
      const result = [];
      const parentList = record.depth ? [...record.parents, { filename: record.filename, stat }] : [];
      let count = 0;
      for await (const dirent of await fs.opendir(record.filename)) {
        signal.throwIfAborted();
        if (++count > maxDirectoryEntries) throw Error('该目录条目过多。');
        if (!validComponent(dirent.name) || (!dirent.isDirectory() && !dirent.isFile())) continue;
        const filename = path.join(record.filename, dirent.name);
        if (!validLocalPath(filename)) continue;
        const child = await fs.lstat(filename, metadata).catch(() => null);
        if (!child || child.isSymbolicLink() || child.ino === 0n) continue;
        const canonical = await fs.realpath(filename).catch(() => '');
        if (!samePath(canonical, filename)) continue;
        if (child.isDirectory() && record.depth < maxDepth) {
          result.push({ name: dirent.name, kind: 'directory', filename, stat: child, parents: parentList, depth: record.depth + 1 });
        } else if (child.isFile() && child.nlink === 1n && child.size <= maxFileBytes) {
          result.push({ name: dirent.name, kind: 'file', filename, stat: child, parents: parentList });
        }
      }
      return result.sort((a, b) => Number(a.kind === 'file') - Number(b.kind === 'file') ||
        a.name.localeCompare(b.name, 'zh-CN', { numeric: true }) || (a.name < b.name ? -1 : Number(a.name > b.name)));
    });
  }

  return {
    async list(folder, filter, offset) {
      if ((folder !== '' && (typeof folder !== 'string' || !folderToken.test(folder))) ||
          !filters.has(filter) || !Number.isSafeInteger(offset) ||
          offset < 0 || offset > maxDirectoryEntries) return null;
      const record = folder === '' ? root : records.get(folder);
      if (!record || record.kind !== 'directory') return null;
      let entries = listed.get(folder);
      if (offset === 0) {
        if (!entries && listed.size >= maxCachedDirectories) return null;
        const previous = new Map(entries?.map((item) => [item.name, item]));
        const snapshot = await readDirectory(record);
        signal.throwIfAborted();
        if (totalEntries - (entries?.length || 0) + snapshot.length > maxTokens) return null;
        for (const row of snapshot) {
          const prior = previous.get(row.name);
          const same = prior?.kind === row.kind && (row.kind === 'directory' ? sameIdentity(row.stat, prior.stat) : sameFile(row.stat, prior.stat));
          if (same) {
            row.id = prior.id;
            previous.delete(row.name);
          } else {
            row.id = randomBytes(16).toString('hex');
          }
        }
        for (const item of previous.values()) {
          records.delete(item.id);
          if (item.kind === 'directory') discardSnapshot(item.id);
        }
        totalEntries += snapshot.length - (entries?.length || 0);
        entries = snapshot;
        listed.set(folder, entries);
      } else if (!entries) return null;
      const visible = filter === 'all' ? entries : entries.filter(({ kind, name }) =>
        kind === 'directory' || extensions[filter].has(path.extname(name).toLowerCase()));
      if (offset > visible.length) return null;
      const page = visible.slice(offset, offset + pageSize);
      const lease = await acquireLocalPath(helper, record.filename, true, signal, page);
      try {
        await verifyParents(record);
        if (record.stat && !sameIdentity(await fs.lstat(record.filename, metadata), record.stat)) throw Error('共享目录已发生变化。');
        if (!lease.valid()) throw Error('共享目录操作已结束。');
        const results = page.flatMap((row, index) => {
          const { id, name, kind, stat } = row;
          if (lease.entries[index] !== '1') {
            records.delete(id);
            return [];
          }
          records.set(id, row);
          return [kind === 'file' ? { id, name, kind, size: Number(stat.size) } : { id, name, kind }];
        });
        return { entries: results, nextOffset: offset + pageSize < visible.length ? offset + pageSize : null };
      } finally {
        lease.close();
      }
    },

    async open(entry) {
      const source = typeof entry === 'string' && folderToken.test(entry) ? records.get(entry) : undefined;
      if (!source || source.kind !== 'file') return null;
      let handle;
      try {
        return await withStablePath(helper, source.filename, false, signal, async () => {
          await verifyParents(source);
          const current = await fs.lstat(source.filename, metadata);
          if (current.isSymbolicLink() || current.nlink !== 1n || !sameFile(current, source.stat)) throw Error('文件已发生变化。');
          handle = await fs.open(source.filename, 'r');
          const opened = await handle.stat(metadata);
          if (opened.nlink !== 1n || !sameFile(opened, source.stat)) throw Error('文件已发生变化。');
          return { handle, stat: opened, name: source.name };
        });
      } catch (error) {
        await handle?.close().catch(() => {});
        throw error;
      }
    }
  };
}

module.exports = { readRemoteFolderConfig, publicRemoteFolderConfig, verifyRemoteFolder, createRemoteFolderBrowser };
