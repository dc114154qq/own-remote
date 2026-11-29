'use strict';

const { app, dialog } = require('electron');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { validateFolderManifest } = require('./folder-manifest');
const { sameIdentity, sameFile, metadata, hashFile, scanFolder, openFolderSource, checkDirectory, selectedDirectory,
  createReceiveTree, verifiedFolderPrefix } = require('./folder-storage');
const { previewMime, openPreviewFile, verifyPreviewFile } = require('./remote-media-preview');

const maxFileBytes = 64 * 1024 ** 3;
const maxPickedFiles = 32;
const chunkSize = 32 * 1024;
const transferID = /^[A-Za-z0-9_-]{22}$/;
const digestPattern = /^[a-f0-9]{64}$/;

function cleanFilename(name) {
  if (typeof name !== 'string' || name.length === 0 || name.length > 128 ||
      /[<>:"/\\|?*\u0000-\u001f]/.test(name) || /^[. ]|[. ]$/.test(name) ||
      /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(name)) return '下载文件';
  return name;
}

function validateFile(value) {
  if (!value || !transferID.test(value.id) || !digestPattern.test(value.sha256) ||
      !Number.isSafeInteger(value.size) || value.size < 0 || value.size > maxFileBytes) throw Error('无效的文件信息。');
}

function isAbsoluteFilePath(filename) {
  return typeof filename === 'string' && filename.length <= 32_767 && path.isAbsolute(filename) &&
    !filename.includes('\0') && !/^\\\\[.?]\\/.test(filename);
}

function isSendableFile(stat) {
  return stat.isFile() && stat.size <= maxFileBytes;
}

async function exists(filename, options) {
  try { return await fs.lstat(filename, options); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

function serializeTransfer(state, operate) {
  const queue = state.queue.then(async () => {
    if (state.cancelled) throw Error('文件传输已结束。');
    return operate();
  });
  state.queue = queue.catch(() => {});
  return queue;
}

class FileTransfer {
  constructor(window, isAuthorized, showLocalDialog = (select) => select()) {
    this.window = window;
    this.permitted = isAuthorized;
    this.showLocalDialog = showLocalDialog;
    this.selection = undefined;
    this.send = undefined;
    this.receive = undefined;
    this.folderSend = undefined;
    this.folderReceive = undefined;
  }

  check(session) {
    const owner = this.permitted(session);
    if (!owner) throw Error('本次会话未授权文件传输。');
    return owner;
  }

  newSend(session) {
    return this.prepareSend(session, async () => {
      const source = await this.showLocalDialog(() => dialog.showOpenDialog(this.window(), {
        title: '选择要发送的文件', properties: ['openFile']
      }));
      return !source || source.canceled ? null : { filename: source.filePaths[0] };
    });
  }

  newDroppedSend(session, filename) {
    if (!isAbsoluteFilePath(filename)) throw Error('拖入的文件路径无效。');
    return this.prepareSend(session, async () => ({ filename, selected: await fs.lstat(filename) }));
  }

  async pickSend(session) {
    this.check(session);
    if (this.send || this.selection || this.folderSend) throw Error('已有发送任务。');
    const selection = { session };
    this.selection = selection;
    const empty = { count: 0, skipped: 0 };
    try {
      const result = await this.showLocalDialog(() => dialog.showOpenDialog(this.window(), {
        title: `选择要发送的文件（最多 ${maxPickedFiles} 个）`, properties: ['openFile', 'multiSelections']
      }));
      if (this.selection !== selection || !result || result.canceled) return empty;
      const files = [];
      const paths = new Set();
      for (const filename of result.filePaths.slice(0, maxPickedFiles)) {
        if (this.selection !== selection) return empty;
        this.check(session);
        if (!isAbsoluteFilePath(filename) || paths.has(filename)) continue;
        paths.add(filename);
        const selected = await fs.lstat(filename).catch(() => null);
        if (selected && isSendableFile(selected)) files.push({ filename, selected });
      }
      if (this.selection !== selection) return empty;
      this.check(session);
      selection.files = files;
      return { count: files.length, skipped: result.filePaths.length - files.length };
    } finally {
      if (this.selection === selection && !selection.files?.length) this.selection = undefined;
    }
  }

  async pickNext(session) {
    this.check(session);
    const selection = this.selection;
    if (selection?.session !== session || !selection.files?.length) return null;
    if (this.send) throw Error('已有发送任务。');
    const source = selection.files.shift();
    try {
      const offer = await this.prepareSend(session, () => source, selection);
      if (this.selection === selection) return offer;
      const state = this.send;
      if (offer && state?.id === offer.id) await this.clearOne('send', state);
      return null;
    } catch {
      if (this.selection !== selection) return null;
      this.check(session);
      return { skipped: 1 };
    } finally {
      if (this.selection === selection && !selection.files.length) this.selection = undefined;
    }
  }

  cancelPick(session) {
    const selection = this.selection;
    if (!selection || selection.session !== session) return;
    this.selection = undefined;
    selection.files?.splice(0);
  }

  async prepareSend(session, selectSource, selection) {
    this.check(session);
    if (this.send || this.selection !== selection || this.folderSend) throw Error('已有发送任务。');
    const current = { session, queue: Promise.resolve() };
    this.send = current;
    try {
      const source = await selectSource();
      this.check(session);
      if (current.cancelled) return null;
      if (!source?.filename) {
        this.send = undefined;
        return null;
      }
      const { filename, selected } = source;
      if (selected && !isSendableFile(selected)) throw Error('请选择不超过 64 GB 的普通文件。');
      const handle = await fs.open(filename, 'r');
      if (current.cancelled) {
        await handle.close();
        return null;
      }
      current.handle = handle;
      const stat = await handle.stat();
      if (!isSendableFile(stat)) throw Error('请选择不超过 64 GB 的普通文件。');
      if (selected && (selected.ino !== stat.ino || selected.dev !== stat.dev)) throw Error('文件在打开期间发生变化。');
      if (selection && (selected.size !== stat.size || selected.mtimeMs !== stat.mtimeMs || selected.ctimeMs !== stat.ctimeMs)) {
        throw Error('文件在选择后发生变化。');
      }
      current.id = randomBytes(16).toString('base64url');
      current.size = stat.size;
      current.mtime = stat.mtimeMs;
      const sha256 = await serializeTransfer(current, () => hashFile(handle));
      this.check(session);
      if (current.cancelled) return null;
      const afterHash = await handle.stat();
      this.check(session);
      if (current.cancelled) return null;
      if (afterHash.size !== current.size || afterHash.mtimeMs !== current.mtime) throw Error('文件在准备期间发生变化。');
      return { id: current.id, name: cleanFilename(path.basename(filename)), size: current.size, sha256 };
    } catch (error) {
      await this.clearOne('send', current);
      throw error;
    }
  }

  async prepareRemoteFolderFile(session, browser, entry, signal, preview = false) {
    this.check(session);
    if (this.send || this.selection || this.folderSend || signal.aborted) return null;
    const current = { session, remoteFolderSignal: signal, preview, queue: Promise.resolve() };
    this.send = current;
    try {
      const source = await browser.open(entry);
      if (!source || current.cancelled || signal.aborted || (preview && (!previewMime(source.name) || source.stat.size === 0n))) {
        await source?.handle.close().catch(() => {});
        await this.clearOne('send', current);
        return null;
      }
      current.handle = source.handle;
      current.sourceStat = source.stat;
      current.size = Number(source.stat.size);
      current.id = randomBytes(16).toString('base64url');
      const sha256 = await serializeTransfer(current, () => hashFile(source.handle, signal));
      this.check(session);
      if (current.cancelled || signal.aborted) throw Error('目录浏览已结束。');
      if (!sameFile(await source.handle.stat(metadata), source.stat)) throw Error('文件在准备期间发生变化。');
      if (current.cancelled || signal.aborted) throw Error('目录浏览已结束。');
      current.offerPrepared = true;
      return { id: current.id, name: source.name, size: current.size, sha256 };
    } catch (error) {
      const cancelled = current.cancelled || signal.aborted;
      await this.clearOne('send', current);
      if (cancelled) return null;
      throw error;
    }
  }

  admitRemoteFolderOffer(session, id, signal) {
    const current = this.send;
    if (!this.permitted(session) || !current?.handle || current.session !== session || current.id !== id ||
        current.remoteFolderSignal !== signal || signal.aborted || current.cancelled || !current.offerPrepared || current.admitted) return false;
    current.admitted = true;
    return true;
  }

  cancelRemoteFolderOffer(session, signal) {
    const current = this.send;
    if (!current || current.session !== session || current.remoteFolderSignal !== signal ||
        (current.admitted && !current.preview)) return undefined;
    void this.clearOne('send', current).catch(() => {});
    return current.offerPrepared ? current.id : undefined;
  }

  async startReceive(session, file) {
    const owner = this.check(session);
    validateFile(file);
    if (this.receive || this.folderReceive) return null;
    if (typeof owner !== 'string') throw Error('无法确认断点续传的设备身份。');
    const current = { session, owner, id: file.id, size: file.size, sha256: file.sha256, queue: Promise.resolve(),
      receiveController: new AbortController() };
    this.receive = current;
    try {
      const selected = await this.showLocalDialog(() => dialog.showSaveDialog(this.window(), {
        title: '保存来自远程设备的文件',
        buttonLabel: '接收',
        defaultPath: path.join(app.getPath('downloads'), cleanFilename(file.name))
      }));
      this.check(session);
      if (!selected || selected.canceled || current.cancelled) {
        await this.clearOne('receive', current);
        return null;
      }
      return await serializeTransfer(current, async () => {
        const name = path.basename(selected.filePath);
        if (cleanFilename(name) !== name) throw Error('目标文件名无效。');
        current.directory = await selectedDirectory(await fs.realpath(path.dirname(selected.filePath)));
        const directory = current.directory.filename;
        current.final = path.join(directory, name);
        if (await exists(current.final)) throw Error('目标已存在，请选择新文件名。');
        const key = createHash('sha256').update(JSON.stringify([owner, name.toLowerCase(), current.size, current.sha256])).digest('hex');
        current.partial = path.join(directory, '.uu-part-' + key);
        const staged = await exists(current.partial, metadata);
        if (staged && (!staged.isFile() || staged.isSymbolicLink() || staged.nlink !== 1n || staged.size > BigInt(current.size))) {
          throw Error('无法安全恢复已存在的部分文件。');
        }
        await checkDirectory(current.directory);
        this.checkReceive(current);
        current.handle = await fs.open(current.partial, staged ? 'r+' : 'wx+');
        const opened = await current.handle.stat(metadata);
        const entry = await fs.lstat(current.partial, metadata);
        await checkDirectory(current.directory);
        this.checkReceive(current);
        if (!opened.isFile() || !entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1n || opened.nlink !== 1n ||
            opened.size > BigInt(current.size) || !sameFile(entry, opened) || (staged && !sameFile(opened, staged))) {
          throw Error('部分文件在打开期间发生变化。');
        }
        current.partialStat = opened;
        current.offset = Number(opened.size);
        return { offset: current.offset };
      });
    } catch (error) {
      await this.clearOne('receive', current);
      throw error;
    }
  }

  checkReceive(state) {
    if (state.cancelled || this.check(state.session) !== state.owner) throw Error('文件传输已结束。');
  }

  async startPreview(session, file) {
    this.check(session);
    validateFile(file);
    const mime = previewMime(file.name);
    if (this.receive || this.folderReceive || !mime || file.size === 0) return null;
    const current = { session, id: file.id, size: file.size, sha256: file.sha256, previewMime: mime,
      offset: 0, queue: Promise.resolve(), previewController: new AbortController() };
    this.receive = current;
    try {
      const handle = await openPreviewFile(app.getPath('temp'));
      if (current.cancelled) {
        await handle.close();
        return null;
      }
      current.handle = handle;
      this.check(session);
      return { offset: 0 };
    } catch (error) {
      await this.clearOne('receive', current);
      throw error;
    }
  }

  finishPreview(session, id, publish) {
    this.check(session);
    const state = this.receive;
    if (!state?.handle || state.session !== session || state.id !== id || !state.previewMime) return null;
    return serializeTransfer(state, async () => {
      const { handle, size, sha256, previewMime: mime } = state;
      if (state.offset !== size || await hashFile(handle, state.previewController.signal) !== sha256 ||
          !await verifyPreviewFile(handle, size, mime) || state.cancelled) return null;
      const result = publish({ session, id, handle, size, mime });
      if (result) {
        state.handle = undefined;
        this.receive = undefined;
      }
      return result;
    });
  }

  async closeReceivePreview(session, id) {
    const state = this.receive;
    if (state?.previewMime && state.session === session && (id === undefined || state.id === id)) {
      await this.clearOne('receive', state);
    }
  }

  async chooseFolder(session) {
    this.check(session);
    if (this.send || this.selection || this.folderSend) throw Error('已有发送任务。');
    const folder = { session, id: randomBytes(16).toString('base64url'), controller: new AbortController(), next: 0 };
    this.folderSend = folder;
    const { signal } = folder.controller;
    try {
      const selection = await this.showLocalDialog(() => dialog.showOpenDialog(this.window(), {
        title: '选择要发送的文件夹', properties: ['openDirectory']
      }), signal);
      if (!selection || selection.canceled || signal.aborted) return null;
      this.check(session);
      const { manifest, files } = await scanFolder(selection.filePaths[0], folder.id, signal);
      signal.throwIfAborted();
      this.check(session);
      folder.manifest = manifest;
      folder.files = files;
      folder.indices = [...files.keys()];
      return manifest;
    } catch (error) {
      if (signal.aborted) return null;
      throw error;
    } finally {
      if (this.folderSend === folder && !folder.manifest) this.folderSend = undefined;
    }
  }

  async receiveFolder(session, value, resume = false) {
    this.check(session);
    const manifest = validateFolderManifest(value);
    if (!manifest || this.receive || this.folderReceive) return false;
    const folder = { session, id: manifest.id, manifest, controller: new AbortController(), next: 0,
      indices: manifest.entries.flatMap((entry, index) => entry.type === 'file' ? [index] : []) };
    this.folderReceive = folder;
    const { signal } = folder.controller;
    try {
      const selection = await this.showLocalDialog(() => dialog.showOpenDialog(this.window(), {
        title: `选择「${manifest.name}」的保存位置（${manifest.entries.length} 项）`,
        defaultPath: app.getPath('downloads'), buttonLabel: '接收文件夹', properties: ['openDirectory']
      }), signal);
      if (!selection || selection.canceled || signal.aborted) return false;
      this.check(session);
      let allowExisting = false;
      if (resume && await exists(path.join(selection.filePaths[0], manifest.name))) {
        const result = await this.showLocalDialog(() => dialog.showMessageBox(this.window(), {
          type: 'question', title: '继续接收文件夹', message: `继续接收已有的「${manifest.name}」？`,
          detail: '校验通过的文件会跳过。已有文件保留，重名且内容不同的文件会停止传输。',
          buttons: ['取消', '校验后继续'], defaultId: 0, cancelId: 0, noLink: true, signal
        }), signal);
        if (result?.response !== 1 || signal.aborted) return false;
        allowExisting = true;
      }
      const directories = await createReceiveTree(selection.filePaths[0], manifest, signal, allowExisting);
      if (resume) folder.next = await verifiedFolderPrefix(manifest, directories, signal);
      signal.throwIfAborted();
      this.check(session);
      folder.directories = directories;
      return resume ? { completed: folder.next } : true;
    } catch (error) {
      if (signal.aborted) return false;
      throw error;
    } finally {
      if (this.folderReceive === folder && !folder.directories) this.folderReceive = undefined;
    }
  }

  skipFolderPrefix(session, id, completed) {
    this.check(session);
    const folder = this.folderSend;
    if (folder?.session !== session || folder.id !== id || !folder.manifest || folder.next !== 0 || this.send ||
        !Number.isSafeInteger(completed) || completed < 0 || completed > folder.indices.length) return false;
    folder.next = completed;
    return true;
  }

  async openFolderFile(session, id, index) {
    this.check(session);
    const folder = this.folderSend;
    if (!folder || folder.session !== session || folder.id !== id || !folder.manifest || folder.indices[folder.next] !== index ||
        !Number.isSafeInteger(index) || this.send) return null;
    const source = folder.files.get(index);
    const entry = folder.manifest.entries[index];
    const state = { session, folder, id: randomBytes(16).toString('base64url'), size: entry.size,
      sourceStat: source.stat, queue: Promise.resolve() };
    this.send = state;
    try {
      return await serializeTransfer(state, async () => {
        state.handle = await openFolderSource(source);
        this.check(session);
        if (state.cancelled) throw Error('文件夹传输已结束。');
        folder.next++;
        return { id: state.id, name: entry.parts.at(-1), size: entry.size, sha256: entry.sha256 };
      });
    } catch (error) {
      await this.clearOne('send', state);
      throw error;
    }
  }

  async receiveFolderFile(session, id, index, file) {
    this.check(session);
    const folder = this.folderReceive;
    if (!folder || folder.session !== session || folder.id !== id || !folder.directories || folder.indices[folder.next] !== index ||
        !Number.isSafeInteger(index) || this.receive || typeof file?.id !== 'string') return null;
    validateFile(file);
    const entry = folder.manifest.entries[index];
    if (file.name !== entry.parts.at(-1) || file.size !== entry.size || file.sha256 !== entry.sha256) return null;
    const directory = folder.directories.get(entry.parts.slice(0, -1).join('/'));
    const state = { session, folder, directory, id: file.id, size: entry.size, sha256: entry.sha256, queue: Promise.resolve() };
    this.receive = state;
    try {
      return await serializeTransfer(state, async () => {
        await checkDirectory(directory);
        this.check(session);
        if (state.cancelled) throw Error('文件夹传输已结束。');
        state.final = path.join(directory.filename, entry.parts.at(-1));
        if (await exists(state.final)) throw Error('目标文件已存在。');
        state.partial = path.join(directory.filename, '.uu-folder-' + randomBytes(16).toString('hex'));
        state.handle = await fs.open(state.partial, 'wx+');
        state.partialStat = await state.handle.stat(metadata);
        await checkDirectory(directory);
        this.check(session);
        if (state.cancelled || !state.partialStat.isFile() || state.partialStat.nlink !== 1n) throw Error('无法安全写入部分文件。');
        state.offset = 0;
        return { offset: 0 };
      });
    } catch (error) {
      await this.clearOne('receive', state);
      throw error;
    }
  }

  finishFolder(session, direction, id) {
    this.check(session);
    if (direction !== 'send' && direction !== 'receive') return false;
    const key = direction === 'send' ? 'folderSend' : 'folderReceive';
    const folder = this[key];
    const ready = direction === 'send' ? folder?.manifest : folder?.directories;
    if (!ready || folder.session !== session || folder.id !== id || folder.next !== folder.indices.length || this[direction]) return false;
    this[key] = undefined;
    return true;
  }

  async closeFolder(session, direction, id) {
    for (const role of direction === undefined ? ['send', 'receive'] : [direction]) {
      if (role !== 'send' && role !== 'receive') continue;
      const key = role === 'send' ? 'folderSend' : 'folderReceive';
      const folder = this[key];
      if (!folder || folder.session !== session || (id !== undefined && id !== folder.id)) continue;
      this[key] = undefined;
      folder.controller.abort();
      const state = this[role];
      if (state?.folder === folder) await this.clearOne(role, state);
    }
  }

  read(session, id, offset) {
    this.check(session);
    const state = this.send;
    if (!state?.handle || state.session !== session || state.id !== id ||
        !Number.isSafeInteger(offset) || offset < 0 || offset >= state.size) throw Error('读取范围无效。');
    if (state.remoteFolderSignal && !state.admitted) throw Error('目录文件的下载尚未确认。');
    return serializeTransfer(state, async () => {
      const stat = await state.handle.stat(state.sourceStat ? metadata : undefined);
      if (state.sourceStat ? !sameFile(stat, state.sourceStat) : stat.size !== state.size || stat.mtimeMs !== state.mtime) {
        throw Error('文件内容发生变化。');
      }
      const buffer = Buffer.alloc(Math.min(chunkSize, state.size - offset));
      const { bytesRead } = await state.handle.read(buffer, 0, buffer.length, offset);
      if (bytesRead !== buffer.length) throw Error('源文件读取不完整。');
      this.check(session);
      return buffer.toString('base64');
    });
  }

  write(session, id, offset, bytes) {
    this.check(session);
    const state = this.receive;
    if (!state?.handle || state.session !== session || state.id !== id ||
        typeof bytes !== 'string' || bytes.length > Math.ceil(chunkSize / 3) * 4) throw Error('没有匹配的接收任务。');
    const buffer = Buffer.from(bytes, 'base64');
    if (!buffer.length || buffer.length > chunkSize || buffer.toString('base64') !== bytes) throw Error('数据块无效。');
    return serializeTransfer(state, async () => {
      if (state.owner) this.checkReceive(state);
      else this.check(session);
      if (offset !== state.offset || offset + buffer.length > state.size) throw Error('接收区段无效。');
      const { bytesWritten } = await state.handle.write(buffer, 0, buffer.length, offset);
      if (bytesWritten !== buffer.length) throw Error('文件写入不完整。');
      state.offset += bytesWritten;
      return state.offset;
    });
  }

  finish(session, id) {
    this.check(session);
    const state = this.receive;
    if (!state?.handle || state.session !== session || state.id !== id || state.previewMime) throw Error('没有匹配的接收任务。');
    return serializeTransfer(state, async () => {
      if (state.offset !== state.size) throw Error('文件尚未接收完整。');
      await state.handle.sync();
      const snapshot = await state.handle.stat(metadata);
      if (!snapshot.isFile() || snapshot.nlink !== 1n || snapshot.size !== BigInt(state.size)) {
        throw Error('部分文件在提交期间发生变化。');
      }
      const verified = await hashFile(state.handle, state.folder?.controller.signal ?? state.receiveController?.signal);
      await checkDirectory(state.directory);
      const entry = await fs.lstat(state.partial, metadata);
      if (entry.isSymbolicLink() || entry.nlink !== 1n || !sameIdentity(entry, state.partialStat) || !sameFile(entry, snapshot)) {
        throw Error('部分文件在提交期间发生变化。');
      }
      if (state.owner) this.checkReceive(state);
      else {
        this.check(session);
        if (state.cancelled) throw Error('文件夹传输已结束。');
      }
      if (verified !== state.sha256) {
        await state.handle.truncate(0);
        throw Error('文件哈希不匹配，已清空损坏的部分文件。');
      }
      await fs.link(state.partial, state.final);
      await state.handle.close().catch(() => {});
      state.handle = undefined;
      await this.removePartial(state);
      if (state.folder) state.folder.next++;
      if (this.receive === state) this.receive = undefined;
    });
  }

  async removePartial(state) {
    if (!state.partialStat) return;
    try {
      await checkDirectory(state.directory);
      const current = await fs.lstat(state.partial, metadata);
      if (current.isFile() && !current.isSymbolicLink() && sameIdentity(current, state.partialStat)) await fs.unlink(state.partial);
    } catch { /* The partial file was removed or moved outside the verified directory. */ }
  }

  async clearOne(direction, state) {
    // Hold the regular receive slot until the partial file is closed so a retry cannot open it concurrently.
    if (!state.receiveController && this[direction] === state) this[direction] = undefined;
    state.cancelled = true;
    state.previewController?.abort();
    state.receiveController?.abort();
    await state.queue;
    await state.handle?.close().catch(() => {});
    state.handle = undefined;
    if (state.folder) await this.removePartial(state);
    if (this[direction] === state) this[direction] = undefined;
  }

  async close(session, direction, id) {
    if (id === undefined) await this.closeFolder(session, direction);
    if ((!direction || direction === 'send') && id === undefined) this.cancelPick(session);
    const validDirections = direction ? [direction] : ['send', 'receive'];
    for (const role of validDirections) {
      if (role !== 'send' && role !== 'receive') continue;
      const state = this[role];
      if (state?.session === session && (id === undefined || id === state.id)) await this.clearOne(role, state);
    }
  }
}

module.exports = { FileTransfer };
