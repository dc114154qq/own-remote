'use strict';

function makeTcpMappingUi({ api, getSession, onError, onNotice }) {
  const $ = (id) => document.getElementById(id);
  const hostDialog = $('host-tcp-mappings-dialog');
  const hostList = $('host-tcp-mappings-list');
  const hostForm = $('host-tcp-mappings-form');
  const hostName = $('host-tcp-mapping-name');
  const hostAddr = $('host-tcp-mapping-host');
  const hostPort = $('host-tcp-mapping-port');
  const hostStatus = $('host-tcp-mappings-status');

  const sessionDialog = $('session-tcp-mappings-dialog');
  const sessionList = $('session-tcp-mappings-list');
  const sessionStatus = $('session-tcp-mappings-status');

  let sessionState = { entries: [], listeners: [], active: 0 };

  function renderHostEntries(entries) {
    hostList.replaceChildren();
    if (!entries.length) {
      const empty = document.createElement('p');
      empty.className = 'muted';
      empty.textContent = '尚未授权任何本机 TCP 服务端口。';
      hostList.append(empty);
      return;
    }
    for (const entry of entries) {
      const row = document.createElement('div');
      row.className = 'controls';
      const label = document.createElement('span');
      label.textContent = `${entry.name} · ${entry.host || '127.0.0.1'}:${entry.port}`;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'danger';
      remove.textContent = '移除';
      remove.addEventListener('click', async () => {
        try {
          const updated = await api.tcpMappingRemove(entry.id);
          renderHostEntries(updated);
          hostStatus.textContent = '已移除该端口授权。';
        } catch (error) {
          hostStatus.textContent = onError(error);
        }
      });
      row.append(label, remove);
      hostList.append(row);
    }
  }

  function renderSessionEntries() {
    sessionList.replaceChildren();
    const call = getSession();
    const activeListeners = new Map((sessionState.listeners || []).map((item) => [item.id, item.port]));
    if (!sessionState.entries?.length) {
      const empty = document.createElement('p');
      empty.className = 'muted';
      empty.textContent = '被控电脑尚未授权任何 TCP 映射端口。';
      sessionList.append(empty);
      sessionStatus.textContent = '';
      return;
    }
    sessionStatus.textContent = `当前活动连接：${sessionState.active || 0}（入口仅监听 127.0.0.1）`;
    for (const entry of sessionState.entries) {
      const row = document.createElement('div');
      row.className = 'controls';
      const listeningPort = activeListeners.get(entry.id);
      const label = document.createElement('span');
      label.textContent = listeningPort ? `${entry.name} → 127.0.0.1:${listeningPort}` : `${entry.name}（未映射）`;
      row.append(label);
      if (listeningPort) {
        const copy = document.createElement('button');
        copy.type = 'button';
        copy.textContent = '复制地址';
        copy.addEventListener('click', () => {
          navigator.clipboard?.writeText(`127.0.0.1:${listeningPort}`).catch(() => {});
          onNotice(`已复制 127.0.0.1:${listeningPort}`);
        });
        const stop = document.createElement('button');
        stop.type = 'button';
        stop.className = 'danger';
        stop.textContent = '停止映射';
        stop.addEventListener('click', async () => {
          if (!call?.tcpMap) return;
          await api.tcpMapStop({ id: call.id, token: call.tcpMap.token, mappingId: entry.id }).catch(() => {});
        });
        row.append(copy, stop);
      } else {
        const portInput = document.createElement('input');
        portInput.type = 'number';
        portInput.min = '0';
        portInput.max = '65535';
        portInput.placeholder = '本地端口(0=自动)';
        portInput.style.width = '120px';
        const start = document.createElement('button');
        start.type = 'button';
        start.textContent = '开启本机映射';
        start.addEventListener('click', async () => {
          if (!call?.tcpMap) return;
          const requestedPort = portInput.value.trim() ? Number(portInput.value) : 0;
          if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
            sessionStatus.textContent = '请输入 0–65535 的本机端口号（0 为自动分配）。';
            return;
          }
          start.disabled = true;
          try {
            const bound = await api.tcpMapListen({ id: call.id, token: call.tcpMap.token, mappingId: entry.id, port: requestedPort });
            sessionStatus.textContent = bound ? `已监听 127.0.0.1:${bound}` : '无法绑定该本机端口，请换一个端口或留空自动分配。';
          } catch (error) {
            sessionStatus.textContent = onError(error);
          } finally {
            start.disabled = false;
          }
        });
        row.append(portInput, start);
      }
      sessionList.append(row);
    }
  }

  hostForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = hostName.value.trim();
    const host = hostAddr?.value.trim() || '127.0.0.1';
    const port = Number(hostPort.value);
    if (!name || !Number.isInteger(port) || port < 1 || port > 65535) {
      hostStatus.textContent = '请输入有效名称和 1–65535 端口。';
      return;
    }
    hostStatus.textContent = '请在本机确认窗口批准端口授权…';
    try {
      const updated = await api.tcpMappingAdd({ name, host, port });
      renderHostEntries(updated);
      hostName.value = '';
      if (hostAddr) hostAddr.value = '';
      hostPort.value = '';
      hostStatus.textContent = '端口授权列表已更新。';
    } catch (error) {
      hostStatus.textContent = onError(error);
    }
  });
  $('host-tcp-mappings-close')?.addEventListener('click', () => hostDialog?.close());
  $('session-tcp-mappings-close')?.addEventListener('click', () => sessionDialog?.close());

  return {
    async openHost() {
      if (!hostDialog || hostDialog.open) return;
      hostStatus.textContent = '';
      try {
        const entries = await api.tcpMappings();
        renderHostEntries(entries);
        hostDialog.showModal();
      } catch (error) {
        onNotice(onError(error));
      }
    },
    openSession() {
      if (!sessionDialog || sessionDialog.open) return;
      renderSessionEntries();
      sessionDialog.showModal();
    },
    updateSessionState(state) {
      sessionState = state || { entries: [], listeners: [], active: 0 };
      if (sessionDialog?.open) renderSessionEntries();
    },
    closeAll() {
      if (hostDialog?.open) hostDialog.close();
      if (sessionDialog?.open) sessionDialog.close();
      sessionState = { entries: [], listeners: [], active: 0 };
    }
  };
}
