'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAX_HANDLES = 64;
const MAX_READ_BYTES = 48 * 1024;
const MAX_WRITE_BYTES = 48 * 1024;
const MAX_DIR_ENTRIES = 4096;

function normalizeRelPath(raw) {
  if (typeof raw !== 'string') return null;
  if (raw.includes('\0') || raw.includes(':')) return null;
  const trimmed = raw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!trimmed) return '';
  const parts = trimmed.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return null;
  }
  return parts.join(path.sep);
}

function insideRoot(rootReal, candidate) {
  const rel = path.relative(rootReal, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function createDiskMountProvider({ rootPath, readOnly = true }) {
  if (typeof rootPath !== 'string' || !path.isAbsolute(rootPath)) throw Error('共享目录路径无效。');
  const rootReal = fs.realpathSync(rootPath);
  const rootStat = fs.statSync(rootReal);
  if (!rootStat.isDirectory()) throw Error('请选择有效的本地目录或磁盘根目录。');

  const handles = new Map();
  let nextHandle = 1;
  let closed = false;

  function resolveExisting(relRaw) {
    const rel = normalizeRelPath(relRaw);
    if (rel === null) return { error: 'EINVAL' };
    const candidate = rel ? path.join(rootReal, rel) : rootReal;
    if (!insideRoot(rootReal, candidate)) return { error: 'EACCES' };
    try {
      const real = fs.realpathSync(candidate);
      if (!insideRoot(rootReal, real)) return { error: 'EACCES' };
      return { fullPath: real, rel };
    } catch (err) {
      return { error: err?.code || 'ENOENT' };
    }
  }

  function resolveTarget(relRaw) {
    const rel = normalizeRelPath(relRaw);
    if (rel === null) return { error: 'EINVAL' };
    if (!rel) return { fullPath: rootReal, rel: '' };
    const candidate = path.join(rootReal, rel);
    if (!insideRoot(rootReal, candidate)) return { error: 'EACCES' };
    const parent = path.dirname(candidate);
    let parentReal;
    try {
      parentReal = fs.realpathSync(parent);
    } catch (err) {
      return { error: err?.code || 'ENOENT' };
    }
    if (!insideRoot(rootReal, parentReal)) return { error: 'EACCES' };
    const finalPath = path.join(parentReal, path.basename(candidate));
    if (!insideRoot(rootReal, finalPath)) return { error: 'EACCES' };
    try {
      const lstat = fs.lstatSync(finalPath);
      if (lstat.isSymbolicLink()) return { error: 'EACCES' };
    } catch { /* target does not exist yet */ }
    return { fullPath: finalPath, rel };
  }

  function statRecord(fullPath) {
    const st = fs.lstatSync(fullPath);
    if (st.isSymbolicLink()) return null;
    const isDir = st.isDirectory();
    return {
      exists: true,
      isDir,
      size: isDir ? 0 : st.size,
      ctimeMs: Math.floor(st.birthtimeMs || st.ctimeMs || Date.now()),
      atimeMs: Math.floor(st.atimeMs || Date.now()),
      mtimeMs: Math.floor(st.mtimeMs || Date.now()),
      readonly: readOnly || (st.mode & 0o222) === 0
    };
  }

  function handle(op, params = {}) {
    if (closed) return { error: 'EBADF' };
    switch (op) {
      case 'stat': {
        const res = resolveExisting(params.path ?? '');
        if (res.error) return { error: res.error };
        try {
          const info = statRecord(res.fullPath);
          return info ? { result: info } : { error: 'EACCES' };
        } catch (err) {
          return { error: err?.code || 'ENOENT' };
        }
      }
      case 'readdir': {
        const res = resolveExisting(params.path ?? '');
        if (res.error) return { error: res.error };
        try {
          const dirents = fs.readdirSync(res.fullPath, { withFileTypes: true });
          const entries = [];
          for (const d of dirents) {
            if (entries.length >= MAX_DIR_ENTRIES) break;
            if (d.isSymbolicLink()) continue;
            const childPath = path.join(res.fullPath, d.name);
            try {
              const info = statRecord(childPath);
              if (info) entries.push({ name: d.name, ...info });
            } catch { /* skip unreadable entry */ }
          }
          return { result: { entries } };
        } catch (err) {
          return { error: err?.code || 'EIO' };
        }
      }
      case 'open': {
        const wantWrite = Boolean(params.write || params.create || params.truncate);
        if (wantWrite && readOnly) return { error: 'EROFS' };
        if (handles.size >= MAX_HANDLES) return { error: 'EMFILE' };
        const target = wantWrite ? resolveTarget(params.path ?? '') : resolveExisting(params.path ?? '');
        if (target.error) return { error: target.error };
        let existed = false;
        let existingDir = false;
        try {
          const st = fs.lstatSync(target.fullPath);
          if (st.isSymbolicLink()) return { error: 'EACCES' };
          existed = true;
          existingDir = st.isDirectory();
        } catch { existed = false; }

        if (params.isDir || existingDir) {
          if (!existed) {
            if (!params.create || readOnly) return { error: readOnly ? 'EROFS' : 'ENOENT' };
            try { fs.mkdirSync(target.fullPath); }
            catch (err) { return { error: err?.code || 'EIO' }; }
          }
          const id = nextHandle++;
          handles.set(id, { fd: null, fullPath: target.fullPath, isDir: true, write: !readOnly && wantWrite });
          return { result: { handle: id, existed, isDir: true, size: 0 } };
        }

        if (!existed && !params.create) return { error: 'ENOENT' };
        if (existed && params.exclusive) return { error: 'EEXIST' };
        let flags = fs.constants.O_RDONLY;
        if (wantWrite) {
          flags = fs.constants.O_RDWR;
          if (params.create) flags |= fs.constants.O_CREAT;
          if (params.truncate) flags |= fs.constants.O_TRUNC;
        }
        try {
          const fd = fs.openSync(target.fullPath, flags, 0o666);
          const st = fs.fstatSync(fd);
          const id = nextHandle++;
          handles.set(id, { fd, fullPath: target.fullPath, isDir: false, write: wantWrite });
          return { result: { handle: id, existed, isDir: false, size: st.size } };
        } catch (err) {
          return { error: err?.code || 'EIO' };
        }
      }
      case 'read': {
        const entry = handles.get(params.handle);
        if (!entry || entry.isDir || entry.fd === null) return { error: 'EBADF' };
        const offset = Number(params.offset);
        const len = Math.min(MAX_READ_BYTES, Math.max(0, Number(params.length) || 0));
        if (!Number.isSafeInteger(offset) || offset < 0) return { error: 'EINVAL' };
        if (len === 0) return { result: { dataB64: '', bytesRead: 0 } };
        const buf = Buffer.allocUnsafe(len);
        try {
          const bytesRead = fs.readSync(entry.fd, buf, 0, len, offset);
          return { result: { dataB64: buf.subarray(0, bytesRead).toString('base64'), bytesRead } };
        } catch (err) {
          return { error: err?.code || 'EIO' };
        }
      }
      case 'write': {
        if (readOnly) return { error: 'EROFS' };
        const entry = handles.get(params.handle);
        if (!entry || entry.isDir || entry.fd === null || !entry.write) return { error: 'EBADF' };
        const offset = Number(params.offset);
        if (!Number.isSafeInteger(offset) || offset < 0 || typeof params.dataB64 !== 'string') return { error: 'EINVAL' };
        const buf = Buffer.from(params.dataB64, 'base64');
        if (buf.length > MAX_WRITE_BYTES) return { error: 'EINVAL' };
        try {
          const written = fs.writeSync(entry.fd, buf, 0, buf.length, offset);
          return { result: { written } };
        } catch (err) {
          return { error: err?.code || 'EIO' };
        }
      }
      case 'truncate': {
        if (readOnly) return { error: 'EROFS' };
        const entry = handles.get(params.handle);
        const size = Number(params.size);
        if (!entry || entry.isDir || entry.fd === null || !entry.write || !Number.isSafeInteger(size) || size < 0) {
          return { error: 'EINVAL' };
        }
        try {
          fs.ftruncateSync(entry.fd, size);
          return { result: { ok: true } };
        } catch (err) {
          return { error: err?.code || 'EIO' };
        }
      }
      case 'flush': {
        const entry = handles.get(params.handle);
        if (!entry || entry.isDir || entry.fd === null) return { result: { ok: true } };
        try {
          if (entry.write) fs.fsyncSync(entry.fd);
          return { result: { ok: true } };
        } catch (err) {
          return { error: err?.code || 'EIO' };
        }
      }
      case 'close': {
        const entry = handles.get(params.handle);
        if (!entry) return { result: { ok: true } };
        handles.delete(params.handle);
        if (entry.fd !== null) {
          try { fs.closeSync(entry.fd); } catch {}
        }
        return { result: { ok: true } };
      }
      case 'mkdir': {
        if (readOnly) return { error: 'EROFS' };
        const target = resolveTarget(params.path ?? '');
        if (target.error) return { error: target.error };
        try {
          fs.mkdirSync(target.fullPath);
          return { result: { ok: true } };
        } catch (err) {
          return { error: err?.code || 'EIO' };
        }
      }
      case 'unlink': {
        if (readOnly) return { error: 'EROFS' };
        const target = resolveExisting(params.path ?? '');
        if (target.error || !target.rel) return { error: target.error || 'EACCES' };
        try {
          fs.unlinkSync(target.fullPath);
          return { result: { ok: true } };
        } catch (err) {
          return { error: err?.code || 'EIO' };
        }
      }
      case 'rmdir': {
        if (readOnly) return { error: 'EROFS' };
        const target = resolveExisting(params.path ?? '');
        if (target.error || !target.rel) return { error: target.error || 'EACCES' };
        try {
          fs.rmdirSync(target.fullPath);
          return { result: { ok: true } };
        } catch (err) {
          return { error: err?.code || 'EIO' };
        }
      }
      case 'rename': {
        if (readOnly) return { error: 'EROFS' };
        const src = resolveExisting(params.from ?? '');
        const dst = resolveTarget(params.to ?? '');
        if (src.error || !src.rel) return { error: src.error || 'EACCES' };
        if (dst.error || !dst.rel) return { error: dst.error || 'EACCES' };
        if (!params.replace && fs.existsSync(dst.fullPath)) return { error: 'EEXIST' };
        try {
          fs.renameSync(src.fullPath, dst.fullPath);
          return { result: { ok: true } };
        } catch (err) {
          return { error: err?.code || 'EIO' };
        }
      }
      case 'utimes': {
        if (readOnly) return { error: 'EROFS' };
        const target = resolveExisting(params.path ?? '');
        if (target.error) return { error: target.error };
        try {
          const atime = Number.isFinite(params.atimeMs) ? params.atimeMs / 1000 : Date.now() / 1000;
          const mtime = Number.isFinite(params.mtimeMs) ? params.mtimeMs / 1000 : Date.now() / 1000;
          fs.utimesSync(target.fullPath, atime, mtime);
          return { result: { ok: true } };
        } catch (err) {
          return { error: err?.code || 'EIO' };
        }
      }
      case 'statfs': {
        try {
          const info = fs.statfsSync(rootReal);
          const totalBytes = Math.max(0, Number(info.bsize) * Number(info.blocks));
          const freeBytes = Math.max(0, Number(info.bsize) * Number(info.bavail));
          return { result: { totalBytes, freeBytes } };
        } catch {
          return { result: { totalBytes: 64 * 1024 * 1024 * 1024, freeBytes: 32 * 1024 * 1024 * 1024 } };
        }
      }
      default:
        return { error: 'ENOSYS' };
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const entry of handles.values()) {
      if (entry.fd !== null) {
        try { fs.closeSync(entry.fd); } catch {}
      }
    }
    handles.clear();
  }

  return {
    rootPath: rootReal,
    readOnly: Boolean(readOnly),
    label: path.basename(rootReal) || rootReal.replace(/[:\\]+$/, '') || 'RemoteDisk',
    handle,
    close
  };
}

module.exports = { createDiskMountProvider, normalizeRelPath };
