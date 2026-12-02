'use strict';

function makeVirtualDisplayUi({ api, getSession, sendCommand, onError, onNotice }) {
  const $ = (id) => document.getElementById(id);
  const hostDialog = $('host-virtual-display-dialog');
  const hostStatus = $('host-virtual-display-status');
  const hostSlots = $('host-virtual-display-slots');
  const hostPreset = $('host-virtual-display-preset');
  const hostHz = $('host-virtual-display-hz');

  const sessionDialog = $('session-virtual-display-dialog');
  const sessionStatus = $('session-virtual-display-status');
  const sessionSlots = $('session-virtual-display-slots');
  const sessionPreset = $('session-virtual-display-preset');
  const sessionHz = $('session-virtual-display-hz');
  const superTakeover = $('session-super-screen-takeover');

  let remoteState = { available: false, superScreen: false, wirelessDisplay: false, maxSlots: 4, monitors: [] };

  function parsePreset(value) {
    const [w, h] = String(value || '1920x1080').split('x').map(Number);
    return { width: w || 1920, height: h || 1080 };
  }

  function renderHostState(state) {
    hostSlots.replaceChildren();
    const unavailable = !state?.driverInstalled;
    hostPreset.disabled = hostHz.disabled = $('host-virtual-display-create').disabled = unavailable;
    if (unavailable) {
      hostStatus.textContent = '额外的虚拟屏功能需要 Own Remote 虚拟显示驱动。';
      return;
    }
    hostStatus.textContent = `驱动已就绪 · 已创建 ${state.monitors.length} / ${state.maxSlots} 块虚拟屏${state.superTakeover ? '（超级屏物理接管中）' : ''}`;
    for (const mon of state.monitors) {
      const row = document.createElement('div');
      row.className = 'controls';
      const label = document.createElement('span');
      label.textContent = `虚拟屏 #${mon.slot + 1} · ${mon.width}×${mon.height} @ ${mon.hz} Hz`;
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'danger';
      del.textContent = '移除';
      del.addEventListener('click', async () => {
        try {
          const next = await api.virtualDisplayRemove(mon.slot);
          renderHostState(next);
        } catch (error) {
          hostStatus.textContent = onError(error);
        }
      });
      row.append(label, del);
      hostSlots.append(row);
    }
  }

  function renderRemoteState() {
    sessionSlots.replaceChildren();
    if (!remoteState.available) {
      sessionStatus.textContent = '被控电脑未启用虚拟显示器授权，或尚未安装 Own Remote 虚拟显示驱动。';
      return;
    }
    sessionStatus.textContent =
      `已创建 ${remoteState.monitors.length} / ${remoteState.maxSlots} 块虚拟屏` +
      (remoteState.superScreen ? ' · 超级屏已开启' : '') +
      (remoteState.wirelessDisplay ? ' · 无线副屏已开启' : '');
    $('session-super-screen-enter').hidden = remoteState.superScreen;
    $('session-super-screen-exit').hidden = !remoteState.superScreen;
    if ($('session-wireless-display-enter')) $('session-wireless-display-enter').hidden = remoteState.wirelessDisplay;
    if ($('session-wireless-display-exit')) $('session-wireless-display-exit').hidden = !remoteState.wirelessDisplay;
    for (const mon of remoteState.monitors) {
      const row = document.createElement('div');
      row.className = 'controls';
      const label = document.createElement('span');
      label.textContent = `虚拟屏 #${mon.slot + 1} · ${mon.width}×${mon.height} @ ${mon.hz} Hz`;
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'danger';
      del.textContent = '移除';
      del.addEventListener('click', () => {
        sendCommand({ type: 'virtual-display-remove', v: 1, slot: mon.slot });
      });
      row.append(label, del);
      sessionSlots.append(row);
    }
  }

  $('host-virtual-display-create')?.addEventListener('click', async () => {
    try {
      const { width, height } = parsePreset(hostPreset.value);
      const hz = Number(hostHz.value) || 60;
      const next = await api.virtualDisplayCreate({ width, height, hz });
      renderHostState(next);
    } catch (error) {
      hostStatus.textContent = onError(error);
    }
  });
  $('host-virtual-display-close')?.addEventListener('click', () => hostDialog?.close());

  $('session-virtual-display-create')?.addEventListener('click', () => {
    const { width, height } = parsePreset(sessionPreset.value);
    const hz = Number(sessionHz.value) || 60;
    if (!sendCommand({ type: 'virtual-display-create', v: 1, width, height, hz })) {
      sessionStatus.textContent = '无法发送创建虚拟屏请求。';
    }
  });
  $('session-super-screen-enter')?.addEventListener('click', () => {
    const { width, height } = parsePreset(sessionPreset.value);
    const hz = Number(sessionHz.value) || 60;
    if (!sendCommand({ type: 'super-screen-enter', v: 1, width, height, hz, takeover: superTakeover.checked })) {
      sessionStatus.textContent = '无法发送超级屏请求。';
    }
  });
  $('session-super-screen-exit')?.addEventListener('click', () => {
    sendCommand({ type: 'super-screen-exit', v: 1 });
  });
  $('session-wireless-display-enter')?.addEventListener('click', () => {
    const { width, height } = parsePreset(sessionPreset.value);
    const hz = Number(sessionHz.value) || 60;
    if (!sendCommand({ type: 'wireless-display-enter', v: 1, width, height, hz })) {
      sessionStatus.textContent = '无法发送无线扩展副屏请求。';
    }
  });
  $('session-wireless-display-exit')?.addEventListener('click', () => {
    sendCommand({ type: 'wireless-display-exit', v: 1 });
  });
  $('session-virtual-display-close')?.addEventListener('click', () => sessionDialog?.close());

  return {
    async openHost() {
      if (!hostDialog || hostDialog.open) return;
      hostStatus.textContent = '正在检测本机虚拟显示器状态…';
      try {
        const state = await api.virtualDisplayState();
        renderHostState(state);
        hostDialog.showModal();
      } catch (error) {
        onNotice(onError(error));
      }
    },
    openSession() {
      const call = getSession();
      if (!sessionDialog || sessionDialog.open || !call) return;
      sendCommand({ type: 'virtual-display-query', v: 1 });
      renderRemoteState();
      sessionDialog.showModal();
    },
    updateRemoteState(state) {
      remoteState = {
        available: state?.available === true,
        superScreen: state?.superScreen === true,
        wirelessDisplay: state?.wirelessDisplay === true,
        maxSlots: Number.isInteger(state?.maxSlots) ? state.maxSlots : 4,
        monitors: Array.isArray(state?.monitors) ? state.monitors : []
      };
      if (sessionDialog?.open) renderRemoteState();
    },
    closeAll() {
      if (hostDialog?.open) hostDialog.close();
      if (sessionDialog?.open) sessionDialog.close();
      remoteState = { available: false, superScreen: false, wirelessDisplay: false, maxSlots: 4, monitors: [] };
    }
  };
}
