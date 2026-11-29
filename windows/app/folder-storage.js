'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { folderLimits, validFolderComponent, validateFolderManifest } = require('./folder-manifest');

const metadata = { bigint: true };

function sameIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function sameFile(left, right) {
  return left.isFile() && sameIdentity(left, right) && left.size === right.size &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

async function hashFile(handle, signal) {
  const hash = createHash('sha256');
  for await (const data of handle.createReadStream({ start: 0, autoClose: false, signal })) hash.update(data);
  return hash.digest('hex');
}

async function directoryRecord(filename, parent) {
  const stat = await fs.lstat(filename, metadata);
  if (!stat.isDirectory() || stat.isSymbolicLink() || await fs.realpath(filename) !== filename) {
    throw Error('文件夹包含重解析点或链接。');
  }
  return { filename, stat, parent };
}

async function selectedDirectory(filename) {
  if (typeof filename !== 'string' || !path.isAbsolute(filename) || filename.includes('\0') ||
      /^\\\\[.?]\\/.test(filename)) throw Error('请选择本机上的文件夹。');
  const initial = await fs.lstat(filename, metadata);
  if (!initial.isDirectory() || initial.isSymbolicLink()) throw Error('请选择普通文件夹。');
  const canonical = await directoryRecord(await fs.realpath(filename));
  if (!sameIdentity(initial, canonical.stat)) throw Error('所选文件夹已发生变化。');
  return canonical;
}

async function checkDirectory(record) {
  if (record.parent) await checkDirectory(record.parent);
  const current = await directoryRecord(record.filename, record.parent);
  if (!sameIdentity(record.stat, current.stat)) throw Error('文件夹在传输期间发生变化。');
}

async function openFolderSource(source) {
  const { filename, stat, parent } = source;
  await checkDirectory(parent);
  if (!sameFile(await fs.lstat(filename, metadata), stat) || await fs.realpath(filename) !== filename) {
    throw Error('源文件在选择后发生变化。');
  }
  const handle = await fs.open(filename, 'r');
  try {
    const opened = await handle.stat(metadata);
    if (!sameFile(opened, stat)) throw Error('源文件在打开期间发生变化。');
    await checkDirectory(parent);
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

async function scanFolder(filename, id, signal) {
  const source = await selectedDirectory(filename);
  const name = path.basename(source.filename);
  if (!validFolderComponent(name)) throw Error('所选文件夹的名称无法传输。');
  const entries = [];
  const files = new Map();
  let total = 0;

  async function scan(directory, prefix) {
    signal.throwIfAborted();
    await checkDirectory(directory);
    for await (const child of await fs.opendir(directory.filename)) {
      signal.throwIfAborted();
      if (!validFolderComponent(child.name)) throw Error('文件夹包含无法传输的名称。');
      const parts = [...prefix, child.name];
      if (entries.length >= folderLimits.entries || parts.length > folderLimits.depth ||
          name.length + 1 + parts.join('/').length > folderLimits.path) throw Error('文件夹超过条目、层级或路径长度上限。');
      const filename = path.join(directory.filename, child.name);
      const stat = await fs.lstat(filename, metadata);
      if (stat.isSymbolicLink() || await fs.realpath(filename) !== filename) throw Error('文件夹包含重解析点或链接。');
      if (stat.isDirectory()) {
        entries.push({ type: 'dir', parts });
        await scan({ filename, stat, parent: directory }, parts);
      } else {
        if (!stat.isFile() || stat.size > BigInt(folderLimits.file)) throw Error('文件夹包含非普通文件或超过 1 GiB 的文件。');
        const size = Number(stat.size);
        total += size;
        if (total > folderLimits.total) throw Error('文件夹总大小超过 4 GiB。');
        files.set(entries.length, { filename, stat, parent: directory });
        entries.push({ type: 'file', parts, size, sha256: '0'.repeat(64) });
      }
    }
  }

  await scan(source, []);
  const manifest = validateFolderManifest({ id, name, entries });
  if (!manifest) throw Error('目录清单过长或包含冲突的路径。');
  for (const [index, file] of files) {
    signal.throwIfAborted();
    const handle = await openFolderSource(file);
    try {
      signal.throwIfAborted();
      manifest.entries[index].sha256 = await hashFile(handle, signal);
      if (!sameFile(await handle.stat(metadata), file.stat)) throw Error('源文件在校验期间发生变化。');
    } finally {
      await handle.close().catch(() => {});
    }
  }
  signal.throwIfAborted();
  return { manifest, files };
}

async function createReceiveTree(filename, manifest, signal, resume = false) {
  const destination = await selectedDirectory(filename);
  const directories = new Map();
  const created = [];

  async function create(parent, name) {
    await checkDirectory(parent);
    signal.throwIfAborted();
    const filename = path.join(parent.filename, name);
    try { await fs.mkdir(filename); }
    catch (error) {
      if (error.code === 'EEXIST') {
        if (resume) return directoryRecord(filename, parent);
        throw Error('所选位置已有同名文件或文件夹，请另选位置。');
      }
      throw error;
    }
    const record = await directoryRecord(filename, parent);
    created.push(record);
    return record;
  }

  try {
    directories.set('', await create(destination, manifest.name));
    for (const { type, parts } of manifest.entries) {
      if (type === 'dir') directories.set(parts.join('/'), await create(directories.get(parts.slice(0, -1).join('/')), parts.at(-1)));
    }
    signal.throwIfAborted();
    return directories;
  } catch (error) {
    for (const record of created.reverse()) {
      try {
        await checkDirectory(record);
        await fs.rmdir(record.filename);
      } catch { /* Keep any directory whose identity changed or that contains data. */ }
    }
    throw error;
  }
}

async function verifiedFolderPrefix(manifest, directories, signal) {
  const indices = manifest.entries.flatMap((entry, index) => entry.type === 'file' ? [index] : []);
  let completed = 0;
  for (const index of indices) {
    signal.throwIfAborted();
    const entry = manifest.entries[index];
    const parent = directories.get(entry.parts.slice(0, -1).join('/'));
    await checkDirectory(parent);
    const filename = path.join(parent.filename, entry.parts.at(-1));
    const stat = await fs.lstat(filename, metadata).catch((error) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) break;
    if (!stat.isFile() || stat.nlink !== 1n || stat.size !== BigInt(entry.size)) throw Error('现有文件与目录清单不匹配。');
    const handle = await openFolderSource({ filename, stat, parent });
    try {
      if (await hashFile(handle, signal) !== entry.sha256 || !sameFile(await handle.stat(metadata), stat)) {
        throw Error('现有文件与目录清单不匹配。');
      }
    } finally { await handle.close(); }
    completed++;
  }
  return completed;
}

module.exports = { sameIdentity, sameFile, metadata, hashFile, scanFolder, openFolderSource, checkDirectory, selectedDirectory,
  createReceiveTree, verifiedFolderPrefix };
