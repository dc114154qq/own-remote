'use strict';

const lockRequest = window.clientLock.request;
const get = (id) => document.getElementById(id);
const form = get('client-lock-form');
const title = get('client-lock-title');
const hint = get('client-lock-hint');
const password = get('client-lock-password');
const newPassword = get('client-lock-new-password');
const confirmPassword = get('client-lock-confirm-password');
const autoLock = get('client-lock-auto');
const message = get('client-lock-error');
const submit = get('client-lock-submit');
const cancel = get('client-lock-cancel');

const formContent = {
  setup: ['设置客户端安全锁', '密码至少 8 位，最多 128 位。请妥善保存密码。', '保存并锁定'],
  unlock: ['解锁客户端', '输入本机安全密码以修改客户端设置。', '解锁'],
  change: ['修改客户端安全锁', '只改自动锁定时，可将新密码留空。', '保存'],
  remove: ['关闭客户端安全锁', '验证当前密码后关闭安全锁并清除自动锁定。', '关闭安全锁']
};

let mode;
let busy = false;
let retryAt = 0;
let retryTimer;

function showError(text = '') {
  message.textContent = text;
  message.hidden = !text;
}

function updateSubmit() {
  clearTimeout(retryTimer);
  const wait = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
  submit.disabled = busy || wait > 0;
  submit.textContent = wait ? `${wait} 秒后重试` : formContent[mode][2];
  if (wait) retryTimer = setTimeout(updateSubmit, Math.min(1000, retryAt - Date.now() + 25));
}

function canUsePassword(value) {
  return value.length >= 8 && value.length <= 128 && new TextEncoder().encode(value).byteLength <= 256 &&
    !/[\p{Cc}\p{Cs}]/u.test(value);
}

function safeError(error) {
  return error?.message?.replace(/^Error invoking remote method 'remote:client-lock': Error: /, '') || '操作失败，请重试。';
}

function clearPasswords() {
  password.value = newPassword.value = confirmPassword.value = '';
}

async function requestCancel() {
  if (busy) return;
  clearPasswords();
  try { await lockRequest({ action: 'cancel' }); }
  catch { showError('窗口暂时无法关闭。'); }
}

cancel.addEventListener('click', requestCancel);
window.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  event.preventDefault();
  void requestCancel();
});
window.addEventListener('pagehide', () => {
  clearTimeout(retryTimer);
  clearPasswords();
});
for (const action of ['contextmenu', 'dragover', 'drop']) {
  window.addEventListener(action, (event) => event.preventDefault());
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!mode || busy || submit.disabled) return;
  showError();
  const options = mode === 'setup' || mode === 'change';
  if (options && (mode === 'setup' || newPassword.value || confirmPassword.value)) {
    if (!canUsePassword(newPassword.value)) {
      showError('请输入 8 至 128 位密码，编码后至多 256 字节，且不含控制字符。');
      newPassword.focus();
      return;
    }
    if (newPassword.value !== confirmPassword.value) {
      showError('两次输入的密码不一致。');
      confirmPassword.focus();
      return;
    }
  }
  const request = { action: options ? 'configure' : mode };
  if (mode !== 'setup') request.currentPassword = password.value;
  if (options) {
    request.autoLock = autoLock.checked;
    if (newPassword.value) request.password = newPassword.value;
  }
  busy = true;
  updateSubmit();
  cancel.disabled = true;
  clearPasswords();
  try {
    await lockRequest(request);
  } catch (error) {
    const state = await lockRequest({ action: 'state' }).catch(() => null);
    retryAt = state?.retryAt || 0;
    showError(safeError(error));
    (mode === 'setup' ? newPassword : password).focus();
  } finally {
    busy = false;
    cancel.disabled = false;
    updateSubmit();
  }
});

lockRequest({ action: 'state' }).then((state) => {
  if (!Object.hasOwn(formContent, state?.mode)) throw Error('安全锁窗口已失效。');
  mode = state.mode;
  retryAt = state.retryAt || 0;
  const details = formContent[mode];
  title.textContent = document.title = details[0];
  hint.textContent = details[1];
  get('client-lock-current-label').textContent = mode === 'unlock' ? '安全密码' : '当前密码';
  get('client-lock-current-field').hidden = mode === 'setup';
  password.required = mode !== 'setup';
  const options = mode === 'setup' || mode === 'change';
  for (const field of ['new', 'confirm', 'auto']) get(`client-lock-${field}-field`).hidden = !options;
  newPassword.required = confirmPassword.required = mode === 'setup';
  autoLock.checked = state.autoLock === true;
  form.hidden = false;
  submit.hidden = false;
  updateSubmit();
  (mode === 'setup' ? newPassword : password).focus();
}).catch(() => { hint.textContent = '安全锁窗口已失效，请关闭后重试。'; });
