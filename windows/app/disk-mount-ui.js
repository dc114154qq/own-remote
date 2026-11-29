'use strict';

function makeDiskMountUi({ api, getSession, onError, onNotice }) {
  const $ = (id) => document.getElementById(id);
  const dialog = $('session-disk-mount-dialog');
  const statusEl = $('session-disk-mount-status');
  const activeEl = $('session-disk-mount-active');
  const rwCheck = $('session-disk-mount-rw');
  const letterSelect = $('session-disk-mount-letter');
  const pickBtn = $('session-disk-mount-pick');
  const unmountBtn = $('session-disk-mount-unmount');
  let latestState = null;

  function render() {
    if (!statusEl || !activeEl) return;
    if (latestState?.mounted && latestState.mount) {
      const m = latestState.mount;
      statusEl.textContent = `已挂载为远端 ${m.driveLetter}:\\（${m.readOnly ? '只读' : '可读写'}）`;
      activeEl.textContent = `当前共享卷：${m.label} → 远端盘符 ${m.driveLetter}:\\`;
      activeEl.hidden = false;
      unmountBtn.hidden = false;
      pickBtn.disabled = true;
    } else if (latestState?.pending) {
      statusEl.textContent = '等待被控电脑确认并挂载虚拟磁盘…';
      activeEl.hidden = true;
      unmountBtn.hidden = false;
      pickBtn.disabled = true;
    } else {
      statusEl.textContent = '将本机目录或磁盘映射为被控电脑上的本地盘符（基于 Dokan2，默认只读）。';
      activeEl.hidden = true;
      unmountBtn.hidden = true;
      pickBtn.disabled = false;
    }
  }

  pickBtn?.addEventListener('click', async () => {
    const call = getSession();
    if (!call || call.role !== 'controller' || !call.diskMount?.live) return;
    const readOnly = !rwCheck.checked;
    if (!readOnly && !window.confirm('确认以「可读写」模式挂载本机目录？被控电脑上的程序将能够修改或删除所选目录中的文件。')) {
      return;
    }
    try {
      const res = await api.diskMountStart({
        id: call.id,
        token: call.diskMount.token,
        readOnly,
        driveLetter: letterSelect.value || ''
      });
      if (res) {
        latestState = res;
        render();
      }
    } catch (error) {
      statusEl.textContent = onError(error);
    }
  });

  unmountBtn?.addEventListener('click', async () => {
    const call = getSession();
    if (!call || !call.diskMount) return;
    try {
      await api.diskMountUnmount({ id: call.id, token: call.diskMount.token });
      latestState = { mounted: false, pending: false, mount: null };
      render();
      onNotice?.('已卸载远端挂载磁盘。');
    } catch (error) {
      statusEl.textContent = onError(error);
    }
  });

  $('session-disk-mount-close')?.addEventListener('click', () => dialog?.close());

  return {
    open() {
      if (!dialog) return;
      render();
      if (!dialog.open) dialog.showModal();
    },
    updateState(state) {
      latestState = state;
      render();
    },
    reportFailure(reason) {
      latestState = { mounted: false, pending: false, mount: null };
      if (statusEl) statusEl.textContent = reason || '磁盘挂载失败。';
      render();
      onNotice?.(reason || '磁盘挂载失败。');
    },
    closeAll() {
      if (dialog?.open) dialog.close();
    }
  };
}

if (typeof window !== 'undefined') window.makeDiskMountUi = makeDiskMountUi;
if (typeof module !== 'undefined') module.exports = { makeDiskMountUi };
