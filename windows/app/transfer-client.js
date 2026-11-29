'use strict';

const fileId = /^[A-Za-z0-9_-]{22}$/;
const fileHash = /^[a-f0-9]{64}$/;
const fileChunkLength = 32768;
const fileRate = 16 * 1024 ** 2;
const fileWindowChunks = 16;
const fileMessageLimit = 140_000;
const fileQueueLimit = 2 * fileWindowChunks + 8;
const fileQueueCharacterLimit = 2 * 1024 ** 2;
const browseConsentTimeout = 60_000;
const browseAdmissionTimeout = 10_000;
const browsePreviewIdleTimeout = 30_000;

function makeFileSession({ channel, session, isPermitted, canStart = () => true, isFolderPermitted = () => false,
  browse, onChange, onFolderChange = () => {}, onStatus }) {
  let incoming;
  let outgoing;
  let pendingBatch;
  let choosing = false;
  let queue = Promise.resolve();
  let depth = 0;
  let queuedCharacters = 0;
  let closed = false;
  let viewing;

  function available() {
    return !closed && channel.readyState === 'open' && isPermitted();
  }

  function canDrop() {
    return available() && canStart() && !choosing && !outgoing && !pendingBatch && !folders.busy();
  }

  function folderPermitted() {
    return available() && isFolderPermitted() && channel.ordered && channel.maxRetransmits === null &&
      channel.maxPacketLifeTime === null && channel.protocol === '';
  }

  function send(message) {
    if (!available()) return false;
    try {
      channel.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  function progress(name, offset, length) {
    onStatus(name + ' · ' + Math.round(offset * 100 / Math.max(1, length)) + '%');
  }

  async function forget(direction, state) {
    if (state.browseTimer !== undefined) clearTimeout(state.browseTimer);
    try {
      await window.remote.closeFile(session, direction, state.id);
    } finally {
      if (direction === 'send' && outgoing === state) outgoing = undefined;
      if (direction === 'receive' && incoming === state) incoming = undefined;
      if (direction === 'receive' && state.preview && viewing === state.preview && !viewing.media) cancelPreview();
    }
  }

  async function cancelBrowseOffer(direction, state, notify = true) {
    if (state.cancelled || (state.browseAdmitted && !state.browsePurpose && !state.preview) ||
        (direction === 'send' ? outgoing : incoming) !== state) return;
    state.cancelled = true;
    if (notify) send({ type: 'cancel', id: state.id });
    onStatus('目录文件下载已取消。');
    await forget(direction, state).catch(() => {});
  }

  function awaitBrowseConsent(direction, state, timeout) {
    clearTimeout(state.browseTimer);
    state.browseTimer = setTimeout(() => { void cancelBrowseOffer(direction, state); }, timeout);
  }

  function sendStatus(description) {
    const waiting = pendingBatch?.waiting;
    const skipped = pendingBatch?.skipped;
    onStatus(description + (waiting ? ` · 排队 ${waiting} 个` : '') + (skipped ? ` · 已跳过 ${skipped} 个` : ''));
  }

  async function offerFile(selected) {
    outgoing = selected;
    try {
      if (!send({ type: 'offer', ...selected })) throw Error('文件通道已关闭。');
    } catch (error) {
      await forget('send', selected);
      throw error;
    }
    if (selected.browseEpoch) awaitBrowseConsent('send', selected, browseConsentTimeout);
    sendStatus(selected.folder ? `发送文件夹中的 ${selected.name}` : `等待对端确认 ${selected.name}`);
  }

  const browser = browse && makeFileBrowse({
    ...browse,
    ready: () => folderPermitted() && canStart() && browse.ready(),
    send,
    async offer(entry, context, stillAllowed) {
      if (!canDrop()) return false;
      choosing = true;
      try {
        const selected = await browse.offer(entry, context.browsePurpose === 'preview');
        if (!selected) return false;
        if (!stillAllowed()) {
          await forget('send', selected);
          return false;
        }
        await offerFile({ ...selected, ...context });
        return true;
      } finally {
        choosing = false;
      }
    }
  });

  const folders = makeFolderSession({
    session, permitted: folderPermitted, idle: () => !choosing && !incoming && !outgoing && !pendingBatch,
    send, offerFile, onChange: onFolderChange, onStatus,
    async abortMember(direction, folderId) {
      const member = direction === 'send' ? outgoing : incoming;
      if (member?.folder === folderId) {
        member.cancelled = true;
        await forget(direction, member);
      }
    }
  });

  function continueBatch() {
    offerNextInBatch().catch(() => {
      if (available()) onStatus('无法继续发送排队的文件。');
    });
  }

  async function offerNextInBatch() {
    if (!available() || !pendingBatch || choosing || outgoing) return;
    const batch = pendingBatch;
    if (!batch.waiting) {
      pendingBatch = undefined;
      return;
    }
    choosing = true;
    try {
      while (batch.waiting && available()) {
        batch.waiting--;
        sendStatus('正在校验本机文件。');
        const selected = await batch.takeNext(session).catch(() => null);
        if (selected && !selected.skipped) {
          await offerFile(selected);
          return;
        }
        batch.skipped++;
      }
      if (available()) sendStatus('没有可继续发送的文件。');
    } finally {
      if (!outgoing && pendingBatch === batch) {
        pendingBatch = undefined;
        await batch.cancel?.(session).catch(() => {});
      }
      choosing = false;
    }
  }

  async function nextChunks(state) {
    if (state.sending || !state.started || state !== outgoing) return;
    const canContinue = () => state === outgoing && !state.cancelled && available() && (!state.folder || folderPermitted()) &&
      (!state.browsePurpose || (folderPermitted() && browse.ready() && browse.configured()));
    state.sending = true;
    try {
      while (canContinue() && state.sent < state.size && state.sent - state.acked < fileWindowChunks * fileChunkLength) {
        if (channel.bufferedAmount > 512 * 1024) {
          await new Promise((resolve) => setTimeout(resolve, 15));
          continue;
        }
        const offset = state.sent;
        const bytes = await window.remote.readFileChunk(session, state.id, offset);
        const length = Math.min(state.size - offset, fileChunkLength);
        const delayMs = Math.ceil(length * 1000 / fileRate);
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (!canContinue() || !send({ type: 'chunk', id: state.id, offset, bytes })) return;
        state.sent += length;
      }
    } catch {
      if (state.cancelled || state !== outgoing || !available()) return;
      send({ type: 'cancel', id: state.id });
      await forget('send', state);
      if (state.folder) {
        await folders.memberEnded('send', state, false);
        return;
      }
      if (pendingBatch) pendingBatch.skipped++;
      sendStatus('发送失败，可重新选择文件继续传输。');
      continueBatch();
    } finally {
      state.sending = false;
    }
  }

  async function finishIncoming(state) {
    let completed = false;
    try {
      const media = state.preview ? await window.remote.finishPreview(session, state.id) :
        await window.remote.finishFile(session, state.id);
      if (incoming !== state || state.cancelled || (state.folder && !folderPermitted())) return;
      if (state.preview && (!media || state.preview !== viewing || !browser.allowsEpoch(state.browseEpoch))) {
        throw Error('远端预览已失效。');
      }
      completed = send({ type: 'done', id: state.id });
      if (state.preview) {
        if (!completed) throw Error('文件通道已关闭。');
        viewing.media = media;
        viewing.resolve(media);
      } else onStatus('已接收并校验 ' + state.name);
    } catch {
      send({ type: 'cancel', id: state.id });
      if (!state.preview) onStatus('文件校验或保存失败。');
    } finally {
      await forget('receive', state);
      if (state.folder) await folders.memberEnded('receive', state, completed);
    }
  }

  async function acceptIncoming(state, packet, member) {
    try {
      const accepted = state.preview ? await window.remote.receivePreview(session, packet) :
        member ? await window.remote.receiveFolderFile(session, packet.folder, packet.index, packet) :
          await window.remote.receiveFile(session, packet);
      if (state.cancelled || state !== incoming) return;
      if (!accepted || (member && (!folderPermitted() || accepted.offset !== 0)) ||
          (state.browseEpoch && !browser.allowsEpoch(state.browseEpoch)) ||
          !send({ type: 'resume', id: state.id, offset: accepted.offset })) {
        send({ type: 'cancel', id: state.id });
        await forget('receive', state);
        if (member) await folders.memberEnded('receive', state, false);
        return;
      }
      state.offset = accepted.offset;
      if (state.browseEpoch) {
        awaitBrowseConsent('receive', state, browseAdmissionTimeout);
        return;
      }
      if (member) folders.memberProgress('receive', state);
      if (state.offset === state.size) await finishIncoming(state);
      else progress(state.name, state.offset, state.size);
    } catch {
      if (state.cancelled || state !== incoming) return;
      send({ type: 'cancel', id: state.id });
      await forget('receive', state);
      if (!state.preview) onStatus('无法保存文件。');
      if (member) await folders.memberEnded('receive', state, false);
    }
  }

  function cancelInvalidBrowseReceive() {
    if (incoming?.browseEpoch && !browser.allowsEpoch(incoming.browseEpoch)) {
      void cancelBrowseOffer('receive', incoming);
    }
    if (viewing?.epoch && !browser.allowsEpoch(viewing.epoch)) cancelPreview();
  }

  function cancelPreview() {
    const view = viewing;
    if (!view) return;
    viewing = undefined;
    if (view.id) {
      if (incoming?.preview === view) void cancelBrowseOffer('receive', incoming);
      void window.remote.closePreview(session, view.id).catch(() => {});
    } else browser.cancel();
    view.resolve(null);
  }

  function startPreview(entry, onProgress) {
    if (viewing || incoming || !browse?.previewReady() || !browser.canPreview(entry) || folders.busy()) return Promise.resolve(null);
    return new Promise((resolve) => {
      const view = { resolve, onProgress };
      viewing = view;
      void browser.preview(entry).then((accepted) => {
        if (viewing === view && !accepted) cancelPreview();
      }).catch(() => { if (viewing === view) cancelPreview(); });
    });
  }

  async function receive(raw) {
    if (closed || !isPermitted()) return;
    let packet;
    try { packet = JSON.parse(raw); } catch { return; }
    if (!packet || typeof packet.type !== 'string') return;
    if (packet.type.startsWith('browse-') && packet.type !== 'browse-resume-ok') {
      // File hashing must not stall ordinary transfer acknowledgements on this channel.
      if (browser) void browser.receive(packet, new TextEncoder().encode(raw).byteLength).catch(() => {});
      cancelInvalidBrowseReceive();
      return;
    }
    if (typeof packet.id !== 'string' || !fileId.test(packet.id)) return;
    if (packet.type.startsWith('folder-')) {
      if (packet.type === 'folder-offer' && !canStart()) {
        send({ type: 'folder-cancel', id: packet.id });
        return;
      }
      const bytes = packet.type === 'folder-offer' ? new TextEncoder().encode(raw).byteLength : 0;
      await folders.receive(packet, bytes);
      return;
    }
    if (packet.type === 'offer') {
      const member = packet.folder !== undefined || packet.index !== undefined;
      const browseOffer = Object.hasOwn(packet, 'browseRequest') || Object.hasOwn(packet, 'browseEpoch') || Object.hasOwn(packet, 'browsePurpose');
      if (incoming || outgoing?.id === packet.id || typeof packet.name !== 'string' || packet.name.length > 128 ||
          !Number.isSafeInteger(packet.size) || packet.size < 0 || typeof packet.sha256 !== 'string' ||
          !fileHash.test(packet.sha256) || (member ? !folders.admitMember(packet) : !canStart() || folders.busy())) {
        send({ type: 'cancel', id: packet.id });
        return;
      }
      const preview = packet.browsePurpose === 'preview' ? viewing : undefined;
      if (browseOffer && (member || (packet.browsePurpose !== undefined && (!preview || preview.id)) || !browser?.acceptsOffer(packet))) {
        send({ type: 'cancel', id: packet.id });
        return;
      }
      const state = { id: packet.id, name: packet.name, size: packet.size, folder: packet.folder,
        browseEpoch: browseOffer ? packet.browseEpoch : undefined, preview };
      if (preview) {
        preview.id = state.id;
        preview.epoch = state.browseEpoch;
      }
      incoming = state;
      if (browseOffer) {
        // Keep processing revocation while the local Save dialog is open.
        awaitBrowseConsent('receive', state, browseConsentTimeout);
        void acceptIncoming(state, packet, member).catch(() => {});
      } else {
        await acceptIncoming(state, packet, member);
      }
    } else if (packet.type === 'browse-resume-ok' && packet.v === 1 && raw.length <= 128 && incoming?.id === packet.id &&
        incoming.browseEpoch && !incoming.cancelled && !incoming.browseAdmitted && Number.isSafeInteger(incoming.offset) &&
        browser.allowsEpoch(incoming.browseEpoch)) {
      const state = incoming;
      clearTimeout(state.browseTimer);
      state.browseAdmitted = true;
      if (state.preview) awaitBrowseConsent('receive', state, browsePreviewIdleTimeout);
      if (state.offset === state.size) await finishIncoming(state);
      else progress(state.name, state.offset, state.size);
    } else if (packet.type === 'chunk' && incoming?.id === packet.id) {
      const state = incoming;
      if (state.browseEpoch && !state.browseAdmitted) {
        await cancelBrowseOffer('receive', state);
        return;
      }
      if (state.cancelled || !Number.isSafeInteger(state.offset) || (state.folder && !folderPermitted())) return;
      try {
        state.offset = await window.remote.writeFileChunk(session, state.id, packet.offset, packet.bytes);
        if (state !== incoming || state.cancelled || (state.folder && !folderPermitted())) return;
        if (state.folder) folders.memberProgress('receive', state);
        if (state.preview) {
          awaitBrowseConsent('receive', state, browsePreviewIdleTimeout);
          state.preview.onProgress?.(state.offset, state.size);
        }
        if (state.offset === state.size) {
          if (state.preview) void finishIncoming(state).catch(() => {});
          else await finishIncoming(state);
        }
        else {
          send({ type: 'ack', id: state.id, offset: state.offset });
          progress(state.name, state.offset, state.size);
        }
      } catch {
        send({ type: 'cancel', id: state.id });
        await forget('receive', state);
        if (state.folder) await folders.memberEnded('receive', state, false);
        else if (!state.preview) onStatus('接收中断，可重连后选择相同的保存位置续传。');
      }
    } else if (packet.type === 'resume' && outgoing?.id === packet.id && !outgoing.started &&
        Number.isSafeInteger(packet.offset) && packet.offset >= 0 && packet.offset <= outgoing.size &&
        (!(outgoing.folder || outgoing.browsePurpose) || (folderPermitted() && packet.offset === 0))) {
      const state = outgoing;
      if (state.browseEpoch) {
        const admitted = folderPermitted() && browse.ready() &&
          await window.remote.admitRemoteFolderOffer(session, state.id).catch(() => false);
        if (outgoing !== state || state.cancelled) return;
        if (!admitted || !folderPermitted() || !send({ type: 'browse-resume-ok', v: 1, id: state.id })) {
          await cancelBrowseOffer('send', state);
          return;
        }
        clearTimeout(state.browseTimer);
        state.browseAdmitted = true;
      }
      state.start = packet.offset;
      state.sent = packet.offset;
      state.acked = packet.offset;
      state.started = true;
      if (state.browsePurpose) awaitBrowseConsent('send', state, browsePreviewIdleTimeout);
      if (state.folder) folders.memberProgress('send', state);
      progress(state.name, state.acked, state.size);
      nextChunks(state).catch(() => {});
    } else if (packet.type === 'ack' && outgoing?.id === packet.id && outgoing.started &&
        Number.isSafeInteger(packet.offset) && packet.offset > outgoing.acked && packet.offset <= outgoing.sent &&
        (!outgoing.folder || folderPermitted())) {
      outgoing.acked = packet.offset;
      if (outgoing.browsePurpose) awaitBrowseConsent('send', outgoing, browsePreviewIdleTimeout);
      if (outgoing.folder) folders.memberProgress('send', outgoing);
      progress(outgoing.name, outgoing.acked, outgoing.size);
      nextChunks(outgoing).catch(() => {});
    } else if (packet.type === 'done' && outgoing?.id === packet.id && outgoing.started && outgoing.sent === outgoing.size &&
        (!outgoing.folder || folderPermitted())) {
      const state = outgoing;
      sendStatus('对端已接收并校验 ' + state.name);
      await forget('send', state);
      if (state.folder) await folders.memberEnded('send', state, true);
      else continueBatch();
    } else if (packet.type === 'cancel') {
      if (outgoing?.id === packet.id) {
        const state = outgoing;
        state.cancelled = true;
        await forget('send', state);
        if (state.folder) {
          await folders.memberEnded('send', state, false);
          return;
        }
        if (pendingBatch) pendingBatch.skipped++;
        sendStatus('文件传输已取消。');
        continueBatch();
      } else if (incoming?.id === packet.id) {
        const state = incoming;
        state.cancelled = true;
        await forget('receive', state);
        if (state.folder) await folders.memberEnded('receive', state, false);
        else onStatus('文件传输已取消。');
      }
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    cancelPreview();
    browser?.close();
    void folders.close();
    folders.refresh();
    if (incoming?.browseTimer !== undefined) clearTimeout(incoming.browseTimer);
    if (outgoing?.browseTimer !== undefined) clearTimeout(outgoing.browseTimer);
    incoming = undefined;
    outgoing = undefined;
    const batch = pendingBatch;
    pendingBatch = undefined;
    onChange(false);
    batch?.cancel?.(session).catch(() => {});
    window.remote.closeFile(session).catch(() => {});
  }

  function refresh() {
    onChange(available());
    folders.refresh();
    refreshBrowse();
  }

  function refreshBrowse(force) {
    browser?.refresh(force);
    cancelInvalidBrowseReceive();
    if (outgoing?.browseEpoch && (!folderPermitted() || (outgoing.browsePurpose && !browse.ready()))) {
      void cancelBrowseOffer('send', outgoing);
    }
  }

  channel.onopen = refresh;
  channel.onclose = close;
  channel.onmessage = ({ data }) => {
    if (closed || !isPermitted() || typeof data !== 'string' || data.length > fileMessageLimit) return;
    if (depth >= fileQueueLimit || queuedCharacters + data.length > fileQueueCharacterLimit) {
      channel.close();
      close();
      return;
    }
    depth++;
    queuedCharacters += data.length;
    queue = queue.then(() => receive(data)).catch(() => {}).finally(() => {
      depth--;
      queuedCharacters -= data.length;
    });
  };
  if (channel.readyState === 'open') refresh();

  return {
    refresh,
    refreshFolder: folders.refresh,
    refreshBrowse,
    revokeBrowseOffer: (id) => {
      if (outgoing?.id === id && outgoing.browseEpoch) void cancelBrowseOffer('send', outgoing);
    },
    canPreview: (entry) => browse?.previewReady() === true && browser.canPreview(entry),
    preview: startPreview,
    cancelPreview,
    browseAvailable: () => browser?.available() === true,
    browseList: (folder, filter, offset) => browser ? browser.list(folder, filter, offset) : Promise.resolve(null),
    browseDownload: (entry) => browser && available() && !incoming && !folders.busy()
      ? browser.download(entry) : Promise.resolve(false),
    browseCancel: () => browser?.cancel(),
    chooseFolder: folders.choose,
    cancelFolder: folders.cancel,
    close,
    canDrop,
    async drop({ count, skipped, takeNext }) {
      if (!canDrop()) throw Error('文件通道未就绪或已有任务。');
      if (!count) {
        onStatus('请拖入本机的普通文件。');
        return;
      }
      pendingBatch = { waiting: count, skipped, takeNext };
      await offerNextInBatch();
    },
    async choose() {
      if (!canDrop()) throw Error('文件通道未就绪或已有任务。');
      choosing = true;
      try {
        onStatus('正在选择本机文件。');
        const selection = await window.remote.pickFiles(session);
        if (!available()) {
          await window.remote.cancelFilePick(session).catch(() => {});
          return;
        }
        if (!selection?.count) {
          onStatus(selection?.skipped ? `没有可发送的文件 · 已跳过 ${selection.skipped} 个` : '');
          return;
        }
        pendingBatch = { waiting: selection.count, skipped: selection.skipped, takeNext: window.remote.pickNextFile,
          cancel: window.remote.cancelFilePick };
      } finally {
        choosing = false;
      }
      await offerNextInBatch();
    }
  };
}
