'use strict';

function makeSignalingProxyEditor({ get, test, origin, onError }) {
  const element = (name) => document.getElementById('network-proxy-' + name);
  const dialog = element('dialog');
  const status = element('status');
  const fields = ['protocol', 'host', 'port', 'username', 'password'];
  let saved;
  let generation = 0;
  let busy = false;

  function refresh() {
    const manual = element('mode').value === 'manual';
    const canKeep = manual && saved?.hasPassword === true && !element('password').value &&
      element('protocol').value === saved.protocol && element('host').value.trim().toLowerCase() === saved.host &&
      Number(element('port').value) === saved.port && element('username').value === saved.username;
    element('manual').hidden = !manual;
    element('keep-label').hidden = !canKeep;
    element('keep').disabled = !canKeep || busy;
    for (const name of fields) element(name).disabled = !manual || busy;
    for (const name of ['mode', 'test', 'save']) element(name).disabled = busy;
  }

  function fill(value) {
    saved = value;
    element('mode').value = value.mode;
    element('protocol').value = value.protocol || 'http';
    element('host').value = value.host || '';
    element('port').value = value.port ?? '';
    element('username').value = value.username || '';
    element('password').value = '';
    element('keep').checked = value.hasPassword === true;
    refresh();
  }

  function draft() {
    const mode = element('mode').value;
    if (mode !== 'manual') return { mode };
    return { mode, protocol: element('protocol').value, host: element('host').value.trim(),
      port: Number(element('port').value), username: element('username').value,
      password: element('password').value, keepPassword: !element('keep').disabled && element('keep').checked };
  }

  async function apply(check) {
    if (!dialog.open || busy) return;
    const request = draft();
    const revision = generation;
    busy = true;
    refresh();
    status.textContent = check ? '正在检测信令连接…' : '正在应用…';
    try {
      if (check) {
        const result = await test({ preference: request, origin: origin() });
        if (revision === generation) status.textContent = result.ok ?
          (result.route === 'direct' ? '信令可达。当前路由为直连。' : `信令可达。已通过 ${result.route} 代理。`) : '无法连接信令，请检查代理设置。';
      } else {
        const result = await get(request);
        if (revision === generation) {
          fill(result);
          status.textContent = '网络代理设置已应用。';
        }
      }
    } catch (error) {
      if (revision === generation) status.textContent = onError(error);
    } finally {
      if (revision === generation) { busy = false; refresh(); }
    }
  }

  element('form').addEventListener('input', refresh);
  element('form').addEventListener('submit', (event) => { event.preventDefault(); void apply(false); });
  element('test').addEventListener('click', () => { void apply(true); });
  element('close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => {
    generation++;
    element('password').value = '';
    busy = false;
  });

  return {
    async open() {
      if (dialog.open) return;
      const revision = ++generation;
      const choice = await get();
      if (revision !== generation || dialog.open) return;
      fill(choice);
      status.textContent = '';
      dialog.showModal();
    },
    close() { generation++; if (dialog.open) dialog.close(); }
  };
}
