'use strict';

(() => {
  const byId = (id) => document.getElementById(id);

  let activeNav = 'device'; // 'device' | 'all' | 'favorites' | 'host' | 'settings'
  let selectedDeviceId = '';
  let activeSettingsTab = 'general';

  function readDeviceRows() {
    const container = byId('devices');
    if (!container) return [];
    return [...container.querySelectorAll('.device')].map((row) => {
      const name = row.querySelector('strong')?.textContent?.trim() || '';
      const meta = row.querySelector('small')?.textContent?.trim() || '';
      const buttons = [...row.querySelectorAll('button')];
      const findBtn = (label) => buttons.find((b) => b.textContent.trim() === label);
      const primaryBtn = buttons[0] || null;
      const favBtn = row.querySelector('.favorite');
      const groupBtn = buttons.find((b) => (b.getAttribute('aria-label') || '').endsWith('的分组'));
      const online = meta.startsWith('在线');
      const remembered = meta.includes('可直接连接') || primaryBtn?.textContent?.trim() === '直接连接';
      const favorite = favBtn?.getAttribute('aria-pressed') === 'true';
      return {
        row,
        id: row.dataset.deviceId,
        name,
        meta,
        online,
        remembered,
        favorite,
        primaryBtn,
        watchBtn: row.querySelector('.view-only-connect') || findBtn('观看'),
        filesBtn: row.querySelector('.file-only-connect') || findBtn('文件传输'),
        tcpBtn: row.querySelector('.tcp-only-connect') || findBtn('端口映射'),
        settingsBtn: findBtn('连接设置') || primaryBtn,
        wakeBtn: findBtn('远程开机') || findBtn('代理开机'),
        favBtn,
        groupBtn,
        removeBtn: row.querySelector('.remove-device'),
      };
    });
  }

  function syncSessionMode() {
    const session = byId('session');
    const inSession = Boolean(session && !session.hidden);
    document.body.classList.toggle('uu-in-session', inSession);
    if (!inSession) {
      const extra = byId('uu-session-extra-tools');
      const toggle = byId('uu-session-more-toggle');
      if (extra) extra.hidden = true;
      if (toggle) toggle.setAttribute('aria-expanded', 'false');
    }
    syncViewVisibility();
  }

  function syncHostState() {
    const stateEl = byId('hosting-state');
    const badge = byId('uu-sidebar-host-badge');
    const topPill = byId('uu-top-host-pill');
    const workspace = byId('workspace');
    const text = stateEl?.textContent?.trim() || '已关闭';
    const isOn = text.startsWith('已开启');
    if (stateEl) stateEl.classList.toggle('active', isOn);
    if (badge) {
      badge.textContent = isOn ? '已开启' : '已关闭';
      badge.classList.toggle('active', isOn);
    }
    if (topPill) {
      topPill.hidden = !workspace || workspace.hidden;
      topPill.textContent = isOn ? '本机被控：已开启' : '本机被控：已关闭';
      topPill.classList.toggle('active', isOn);
    }
  }

  function setSettingsTab(tab) {
    activeSettingsTab = tab;
    for (const btn of document.querySelectorAll('.uu-tab[data-settings-tab]')) {
      const active = btn.dataset.settingsTab === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    }
    for (const pane of document.querySelectorAll('.uu-settings-pane[data-tab-pane]')) {
      pane.hidden = pane.dataset.tabPane !== tab;
    }
  }

  function syncDeviceDetail(rows) {
    const detail = byId('uu-device-detail');
    if (!detail) return;
    const chosen = rows.find((item) => item.id === selectedDeviceId) || rows[0] || null;
    if (!chosen) {
      selectedDeviceId = '';
      return;
    }
    selectedDeviceId = chosen.id;

    const status = byId('uu-detail-status');
    const nameEl = byId('uu-detail-name');
    const stage = byId('uu-hero-stage');
    const cta = byId('uu-hero-connect');
    const sub = byId('uu-hero-sub');
    const fav = byId('uu-detail-fav');
    const group = byId('uu-detail-group');
    const remove = byId('uu-detail-remove');
    const dockFiles = byId('uu-dock-files');
    const dockWatch = byId('uu-dock-watch');
    const dockTcp = byId('uu-dock-tcp');
    const dockWake = byId('uu-dock-wake');
    const dockMore = byId('uu-dock-more');

    if (status) {
      status.textContent = chosen.online ? '在线' : '离线';
      status.classList.toggle('online', chosen.online);
      status.classList.toggle('offline', !chosen.online);
    }
    if (nameEl) nameEl.textContent = chosen.name;
    if (stage) stage.classList.toggle('offline', !chosen.online);

    if (cta) {
      if (chosen.online) {
        cta.textContent = chosen.remembered ? '进入桌面 ›' : '配对并进入桌面 ›';
        cta.disabled = Boolean(chosen.primaryBtn?.disabled);
      } else if (chosen.wakeBtn) {
        cta.textContent = '远程开机 ›';
        cta.disabled = Boolean(chosen.wakeBtn.disabled);
      } else {
        cta.textContent = '设备当前离线';
        cta.disabled = true;
      }
    }
    if (sub) {
      sub.textContent = chosen.online
        ? (chosen.remembered ? 'UDP P2P 一键直连' : '首次连接需要输入被控电脑配对码')
        : (chosen.wakeBtn ? '已记录网卡 MAC，可发送远程唤醒包' : chosen.meta);
    }
    if (fav) {
      fav.textContent = chosen.favorite ? '★ 已收藏' : '☆ 收藏';
      fav.classList.toggle('active', chosen.favorite);
      fav.hidden = !chosen.favBtn;
    }
    if (group) {
      group.textContent = chosen.groupBtn?.textContent?.trim() || '未分组';
      group.hidden = !chosen.groupBtn;
    }
    if (remove) remove.disabled = !chosen.removeBtn || chosen.removeBtn.disabled;

    if (dockFiles) {
      dockFiles.disabled = !chosen.filesBtn || chosen.filesBtn.disabled;
      dockFiles.title = chosen.filesBtn ? '独立文件传输会话' : '配对并授予文件权限后可用';
    }
    if (dockWatch) {
      dockWatch.disabled = !chosen.watchBtn || chosen.watchBtn.disabled;
      dockWatch.title = chosen.watchBtn ? '仅观看模式（不操控键鼠）' : '配对授权后可用';
    }
    if (dockTcp) {
      dockTcp.disabled = !chosen.tcpBtn || chosen.tcpBtn.disabled;
      dockTcp.title = chosen.tcpBtn ? '独立 TCP 端口映射（无画面）' : '配对并授予操控权限后可用';
    }
    if (dockWake) {
      dockWake.hidden = chosen.online || !chosen.wakeBtn;
      dockWake.disabled = Boolean(chosen.wakeBtn?.disabled);
    }
    if (dockMore) {
      dockMore.disabled = !chosen.settingsBtn || chosen.settingsBtn.disabled;
    }
  }

  function renderSidebarDevices(rows) {
    const list = byId('uu-sidebar-devices');
    if (!list) return;
    list.replaceChildren(...rows.map((item) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'uu-nav-item';
      if (activeNav === 'device' && item.id === selectedDeviceId) btn.classList.add('active');

      const icon = document.createElement('span');
      icon.className = 'uu-dev-icon' + (item.online ? ' online' : '');
      icon.setAttribute('aria-hidden', 'true');
      icon.innerHTML = '<svg viewBox="0 0 16 16" width="13" height="13" fill="currentColor"><path d="M2 3h5v4H2V3Zm7 0h5v4H9V3ZM2 9h5v4H2V9Zm7 0h5v4H9V9Z"/></svg>';

      const label = document.createElement('span');
      label.className = 'uu-nav-label';
      label.textContent = item.name;

      const dot = document.createElement('span');
      dot.className = 'uu-nav-dot' + (item.online ? ' online' : '');

      btn.append(icon, label, dot);
      btn.addEventListener('click', () => {
        selectedDeviceId = item.id;
        activeNav = 'device';
        syncAll();
      });
      return btn;
    }));
  }

  function syncNavHighlight() {
    for (const btn of document.querySelectorAll('.uu-nav-item[data-nav]')) {
      btn.classList.toggle('active', btn.dataset.nav === activeNav);
    }
  }

  function syncViewVisibility() {
    const session = byId('session');
    const inSession = Boolean(session && !session.hidden);
    const detail = byId('uu-device-detail');
    const allPanel = byId('uu-all-devices-panel');
    const settingsPanel = byId('uu-settings-panel');
    const pairForm = byId('pair-form');
    const pairingOpen = Boolean(pairForm && !pairForm.hidden);
    const rows = readDeviceRows();

    if (inSession) {
      if (detail) detail.hidden = true;
      if (allPanel) allPanel.hidden = true;
      if (settingsPanel) settingsPanel.hidden = true;
      return;
    }

    if (pairingOpen && activeNav === 'device') {
      // Keep pairing form immediately visible when triggered from the hero view.
      activeNav = 'all';
    }

    const showDetail = activeNav === 'device' && rows.length > 0;
    const showAll = activeNav === 'all' || activeNav === 'favorites' || (activeNav === 'device' && rows.length === 0);
    const showSettings = activeNav === 'settings' || activeNav === 'host';

    if (detail) detail.hidden = !showDetail;
    if (allPanel) allPanel.hidden = !showAll;
    if (settingsPanel) settingsPanel.hidden = !showSettings;

    const heading = byId('uu-devices-heading');
    if (heading) heading.textContent = activeNav === 'favorites' ? '收藏设备' : '全部设备';
    for (const item of rows) {
      const hidden = activeNav === 'favorites' && !item.favorite;
      if (item.row.hidden !== hidden) item.row.hidden = hidden;
    }
    const settingsTitle = byId('uu-settings-heading');
    if (settingsTitle) settingsTitle.textContent = activeNav === 'host' ? '本机被控与设置' : '设置';
    syncNavHighlight();
  }

  function syncAll() {
    const rows = readDeviceRows();
    if (rows.length > 0 && (!selectedDeviceId || !rows.some((r) => r.id === selectedDeviceId))) {
      const preferred = rows.find((r) => r.online) || rows[0];
      selectedDeviceId = preferred.id;
    }
    syncDeviceDetail(rows);
    renderSidebarDevices(rows);
    syncHostState();
    syncViewVisibility();
  }

  function selectedRow() {
    return readDeviceRows().find((item) => item.id === selectedDeviceId) || null;
  }

  function bindShellEvents() {
    window.addEventListener('remote-session-ended', () => {
      activeNav = 'all';
      syncSessionMode();
      syncAll();
    });
    byId('uu-brand-home')?.addEventListener('click', () => {
      activeNav = readDeviceRows().length > 0 ? 'device' : 'all';
      syncAll();
    });
    byId('uu-top-host-pill')?.addEventListener('click', () => {
      activeNav = 'host';
      setSettingsTab('general');
      syncAll();
    });

    for (const [toggleId, bodyId] of [
      ['uu-nav-devices-toggle', 'uu-nav-devices-body'],
      ['uu-nav-tools-toggle', 'uu-nav-tools-body'],
    ]) {
      byId(toggleId)?.addEventListener('click', () => {
        const btn = byId(toggleId);
        const body = byId(bodyId);
        if (!btn || !body) return;
        const expanded = btn.getAttribute('aria-expanded') !== 'false';
        btn.setAttribute('aria-expanded', String(!expanded));
        body.hidden = expanded;
      });
    }

    byId('uu-nav-all-devices')?.addEventListener('click', () => {
      activeNav = 'all';
      syncAll();
    });
    byId('uu-nav-favorites')?.addEventListener('click', () => {
      activeNav = 'favorites';
      syncAll();
    });
    byId('uu-nav-host')?.addEventListener('click', () => {
      activeNav = 'host';
      setSettingsTab('general');
      syncAll();
    });
    byId('uu-nav-settings')?.addEventListener('click', () => {
      activeNav = 'settings';
      syncAll();
    });

    for (const btn of document.querySelectorAll('.uu-tab[data-settings-tab]')) {
      btn.addEventListener('click', () => setSettingsTab(btn.dataset.settingsTab));
    }

    const triggerHeroAction = () => {
      const chosen = selectedRow();
      if (!chosen) return;
      if (chosen.online && chosen.primaryBtn && !chosen.primaryBtn.disabled) {
        chosen.primaryBtn.click();
      } else if (!chosen.online && chosen.wakeBtn && !chosen.wakeBtn.disabled) {
        chosen.wakeBtn.click();
      }
    };
    byId('uu-hero-connect')?.addEventListener('click', (event) => {
      event.stopPropagation();
      triggerHeroAction();
    });
    byId('uu-hero-stage')?.addEventListener('click', triggerHeroAction);
    byId('uu-hero-stage')?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        triggerHeroAction();
      }
    });

    byId('uu-dock-files')?.addEventListener('click', () => selectedRow()?.filesBtn?.click());
    byId('uu-dock-watch')?.addEventListener('click', () => selectedRow()?.watchBtn?.click());
    byId('uu-dock-tcp')?.addEventListener('click', () => selectedRow()?.tcpBtn?.click());
    byId('uu-dock-wake')?.addEventListener('click', () => selectedRow()?.wakeBtn?.click());
    byId('uu-dock-more')?.addEventListener('click', () => selectedRow()?.settingsBtn?.click());
    byId('uu-detail-more')?.addEventListener('click', () => selectedRow()?.settingsBtn?.click());
    byId('uu-detail-fav')?.addEventListener('click', () => selectedRow()?.favBtn?.click());
    byId('uu-detail-group')?.addEventListener('click', () => selectedRow()?.groupBtn?.click());
    byId('uu-detail-remove')?.addEventListener('click', () => selectedRow()?.removeBtn?.click());
    byId('uu-quickstart-add')?.addEventListener('click', () => byId('host-remote-apps')?.click());

    byId('uu-session-more-toggle')?.addEventListener('click', () => {
      const extra = byId('uu-session-extra-tools');
      const btn = byId('uu-session-more-toggle');
      if (!extra || !btn) return;
      const open = extra.hidden;
      extra.hidden = !open;
      btn.setAttribute('aria-expanded', String(open));
      btn.textContent = open ? '收起工具 ▴' : '更多工具 ▾';
    });

    const devicesEl = byId('devices');
    if (devicesEl) {
      new MutationObserver(() => syncAll()).observe(devicesEl, {
        childList: true,
        subtree: true,
        attributes: true,
        // Row visibility belongs to this shell's filter. Observing it feeds our writes back into the observer.
        attributeFilter: ['disabled', 'aria-pressed'],
      });
    }
    for (const watchedId of ['session', 'workspace', 'pair-form', 'hosting-state']) {
      const target = byId(watchedId);
      if (!target) continue;
      new MutationObserver(() => {
        if (watchedId === 'session') syncSessionMode();
        else syncAll();
      }).observe(target, { attributes: true, attributeFilter: ['hidden'], childList: true, characterData: true, subtree: watchedId === 'hosting-state' });
    }
  }

  window.addEventListener('DOMContentLoaded', () => {
    bindShellEvents();
    setSettingsTab('general');
    syncSessionMode();
    syncAll();
  });
})();
