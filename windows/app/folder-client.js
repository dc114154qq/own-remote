'use strict';

const folderHelloId = 'AAAAAAAAAAAAAAAAAAAAAA';
const folderApprovalTimeout = 120_000;
const folderIdleTimeout = 60_000;

function makeFolderSession({ session, permitted, idle, send, offerFile, abortMember, onChange, onStatus }) {
  let state;
  let peerReady = false;
  let peerResume = false;
  let lastHello = -Infinity;
  let lastOffer = -Infinity;

  function update() {
    onChange(permitted() && peerReady, Boolean(state));
  }

  function timeout(active, duration, message) {
    clearTimeout(active.timer);
    active.timer = setTimeout(() => stop(active, message), duration);
  }

  function useManifest(active, manifest) {
    active.id = manifest.id;
    active.entries = manifest.entries;
    active.members = manifest.entries.flatMap((entry, index) => entry.type === 'file' ? [index] : []);
    active.completed = 0;
  }

  function release(active) {
    if (state !== active) return;
    clearTimeout(active.timer);
    state = undefined;
    update();
  }

  async function stop(active, message, tellPeer = true) {
    if (!active || state !== active || active.phase === 'closing') return;
    active.phase = 'closing';
    clearTimeout(active.timer);
    if (tellPeer && active.id) send({ type: 'folder-cancel', id: active.id });
    try {
      if (active.id) await abortMember(active.direction, active.id).catch(() => {});
    } finally {
      await window.remote.closeFolder(session, active.direction, active.id).catch(() => {});
      release(active);
      onStatus(message);
    }
  }

  function refresh() {
    if (!permitted()) {
      peerReady = false;
      peerResume = false;
      lastHello = -Infinity;
      void stop(state, '直连中断，文件夹传输已停止。', false);
    } else if (!peerReady && performance.now() - lastHello >= 1000) {
      lastHello = performance.now();
      send({ type: 'folder-hello', id: folderHelloId, version: 1, resume: true });
    }
    update();
  }

  function progress(active) {
    timeout(active, folderIdleTimeout, '文件夹传输超时。');
  }

  async function sendNext(active) {
    if (state !== active || active.phase !== 'transfer' || !permitted()) return;
    const index = active.members[active.completed];
    try {
      if (index === undefined) {
        if (!await window.remote.finishFolder(session, 'send', active.id)) throw Error('Unread folder member');
        if (state !== active || active.phase !== 'transfer' || !permitted()) return;
        active.phase = 'final';
        if (!send({ type: 'folder-finish', id: active.id })) throw Error('Folder channel closed');
        progress(active);
        return;
      }
      const selected = await window.remote.openFolderFile(session, active.id, index);
      if (state !== active || active.phase !== 'transfer' || !permitted()) return;
      if (!selected || !validMember(active, { ...selected, folder: active.id, index })) throw Error('Folder source changed');
      await offerFile({ ...selected, folder: active.id, index });
      progress(active);
    } catch {
      await stop(active, '文件夹发送失败，请重新选择原文件夹。');
    }
  }

  function validMember(active, packet) {
    if (!active || active.phase !== 'transfer' || active.id !== packet.folder || active.id === packet.id ||
        !Number.isSafeInteger(packet.index) || active.members[active.completed] !== packet.index) return false;
    const entry = active.entries[packet.index];
    return Boolean(entry && packet.name === entry.parts.at(-1) && packet.size === entry.size && packet.sha256 === entry.sha256);
  }

  async function receiveOffer(packet, bytes) {
    if (state?.id === packet.id) return;
    const now = performance.now();
    if (now - lastOffer < 750) return;
    lastOffer = now;
    const manifest = bytes <= 131_072 ? validateFolderManifest(packet) : null;
    if (!manifest || state || !idle() || packet.id === folderHelloId) {
      send({ type: 'folder-cancel', id: packet.id });
      return;
    }
    const active = { direction: 'receive', phase: 'approval', memberIds: new Set(), resume: peerResume && packet.resume === true };
    useManifest(active, manifest);
    state = active;
    update();
    timeout(active, folderApprovalTimeout, '选择接收位置超时。');
    onStatus(`等待本机选择「${manifest.name}」的保存位置。`);
    try {
      const accepted = await window.remote.receiveFolder(session, manifest, active.resume);
      if (state !== active || active.phase !== 'approval' || !permitted()) return;
      const completed = active.resume ? accepted?.completed : 0;
      if (!accepted || !Number.isSafeInteger(completed) || completed < 0 || completed > active.members.length ||
          !send({ type: 'folder-accept', id: active.id, completed: active.resume ? completed : undefined })) {
        await stop(active, '未接收文件夹。');
        return;
      }
      active.completed = completed;
      active.phase = 'transfer';
      progress(active);
    } catch {
      await stop(active, '无法接收文件夹，请选择可写入且没有同名文件夹的位置。');
    }
  }

  async function receive(packet, bytes) {
    if (!permitted()) return;
    if (packet.type === 'folder-hello') {
      if (packet.id !== folderHelloId || packet.version !== 1 || (packet.ack !== undefined && packet.ack !== true)) return;
      if (packet.ack === undefined && !send({ type: 'folder-hello', id: folderHelloId, version: 1, ack: true, resume: true })) return;
      peerReady = true;
      peerResume = packet.resume === true;
      update();
      return;
    }
    if (!peerReady) return;
    if (packet.type === 'folder-offer') {
      void receiveOffer(packet, bytes);
      return;
    }
    const active = state;
    if (active?.id !== packet.id || active.phase === 'closing') return;
    if (packet.type === 'folder-cancel') {
      await stop(active, '对端取消或无法接收文件夹。', false);
    } else if (packet.type === 'folder-accept' && active.direction === 'send' && active.phase === 'approval') {
      const completed = active.resume ? packet.completed : 0;
      if (!Number.isSafeInteger(completed) || completed < 0 || completed > active.members.length ||
          (completed && !await window.remote.skipFolderPrefix(session, active.id, completed))) {
        await stop(active, '对端续传位置无效。');
        return;
      }
      if (state !== active || active.phase !== 'approval' || !permitted()) return;
      active.completed = completed;
      active.phase = 'transfer';
      progress(active);
      await sendNext(active);
    } else if (packet.type === 'folder-finish' && active.direction === 'receive' && active.phase === 'transfer') {
      try {
        if (active.completed !== active.members.length || !await window.remote.finishFolder(session, 'receive', active.id)) {
          throw Error('Incomplete folder');
        }
        if (state !== active || active.phase !== 'transfer' || !permitted()) return;
        if (!send({ type: 'folder-done', id: active.id })) throw Error('Folder channel closed');
        release(active);
        onStatus(`文件夹已保存 · ${active.completed} 个文件通过校验。`);
      } catch {
        await stop(active, '文件夹未完成，已校验的文件保留。');
      }
    } else if (packet.type === 'folder-done' && active.direction === 'send' && active.phase === 'final') {
      release(active);
      onStatus(`对端已接收文件夹 · ${active.completed} 个文件通过校验。`);
    }
  }

  return {
    busy: () => Boolean(state),
    refresh,
    receive,
    close: () => stop(state, '文件夹传输已停止。', false),
    cancel: () => stop(state, '文件夹传输已取消。'),
    admitMember(packet) {
      const active = state;
      if (!permitted() || active?.direction !== 'receive' || !validMember(active, packet) || active.memberIds.has(packet.id)) {
        return false;
      }
      active.memberIds.add(packet.id);
      return true;
    },
    async memberEnded(direction, member, completed) {
      const active = state;
      if (active?.direction !== direction || active.id !== member.folder || active.phase !== 'transfer') return;
      if (!completed) {
        await stop(active, '文件夹未完成，已校验的文件保留。');
        return;
      }
      active.completed++;
      progress(active);
      if (direction === 'send') await sendNext(active);
    },
    memberProgress(direction, member) {
      if (state?.direction === direction && state.phase === 'transfer' && state.id === member.folder) progress(state);
    },
    async choose() {
      if (state || !peerReady || !permitted() || !idle()) throw Error('文件夹通道未就绪或已有传输任务。');
      const active = { direction: 'send', phase: 'choosing', resume: peerResume };
      state = active;
      update();
      onStatus('请选择并校验本机文件夹。');
      try {
        const selection = await window.remote.chooseFolder(session);
        if (state !== active || active.phase !== 'choosing' || !permitted()) return;
        if (!selection) {
          release(active);
          onStatus('');
          return;
        }
        const manifest = validateFolderManifest(selection);
        if (!manifest) throw Error('Invalid folder manifest');
        useManifest(active, manifest);
        active.phase = 'approval';
        if (!send({ type: 'folder-offer', ...manifest, resume: active.resume || undefined })) throw Error('Folder channel closed');
        timeout(active, folderApprovalTimeout, '等待对端接收文件夹超时。');
        onStatus(`等待对端接收「${manifest.name}」 · ${active.members.length} 个文件。`);
      } catch {
        await stop(active, '无法发送文件夹，请检查权限、文件名和大小。');
      }
    }
  };
}
