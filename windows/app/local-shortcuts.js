'use strict';

const localShortcutActions = {
  previousDisplay: '切换上一个屏幕',
  nextDisplay: '切换下一个屏幕',
  mini: '切换小窗模式',
  fullscreen: '切换全屏',
  mute: '静音或取消静音',
  privacy: '切换防窥屏',
  pointerLock: '切换鼠标锁定（FPS）',
  floatingBall: '显示或隐藏悬浮球',
  hideAllWindows: '隐藏或显示全部窗口（老板键）',
  sendCad: '向被控电脑发送 Ctrl+Alt+Del',
  taskManager: '打开远端任务管理器',
  showDesktop: '显示远端桌面 (Win+D)',
  showWindows: '远端多任务视图 (Win+Tab)',
  screenshot: '截取远端画面保存',
  viewOnly: '切换仅观看或操控',
  files: '发送文件',
  network: '显示或隐藏网络状态',
  disconnect: '结束远程会话'
};

const shortcutModifierNames = ['Ctrl', 'Alt', 'Shift', 'Win'];
const shortcutCode = /^(?:Key[A-Z]|Digit[0-9]|F(?:[1-9]|1[0-2])|Arrow(?:Up|Down|Left|Right)|Space|Tab|Enter|Escape|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Backquote|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Comma|Period|Slash|Numpad(?:[0-9]|Add|Subtract|Multiply|Divide|Decimal|Enter))$/;
const standaloneFunction = /^F(?:[1-9]|1[0-2])$/;

function defaultLocalShortcuts() {
  return Object.fromEntries(Object.keys(localShortcutActions).map((action) => [action, action === 'mini' ? { code: 'KeyU', modifiers: 3 } : null]));
}

function shortcutIdentity({ code, modifiers }) {
  return modifiers + ':' + code;
}

function validateLocalShortcut(entry) {
  const { code, modifiers } = entry || {};
  if (typeof code !== 'string' || !shortcutCode.test(code) || !Number.isInteger(modifiers) || modifiers < 0 || modifiers > 15 ||
      (modifiers === 0 && !standaloneFunction.test(code))) {
    throw Error('请按组合键，或单独按 F1–F12。');
  }
  const ctrl = (modifiers & 1) !== 0;
  const alt = (modifiers & 2) !== 0;
  const shift = (modifiers & 4) !== 0;
  const win = (modifiers & 8) !== 0;
  if (win || (alt && ['Tab', 'Escape', 'F4', 'Space'].includes(code)) || (ctrl && code === 'Escape') ||
      (ctrl && alt && code === 'Delete') || (alt && shift && !ctrl) ||
      (ctrl && shift && ['Escape', 'KeyI', 'KeyJ'].includes(code)) || (ctrl && !alt && code === 'KeyR') ||
      (modifiers === 7 && code === 'KeyP') || (modifiers === 0 && ['F5', 'F11', 'F12'].includes(code))) {
    throw Error('该快捷键由 Windows 或本机防窥功能保留。');
  }
  return { code, modifiers };
}

function validateLocalShortcuts(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== Object.keys(localShortcutActions).length ||
      !Object.keys(localShortcutActions).every((action) => Object.hasOwn(value, action))) throw Error('快捷键设置无效。');
  const used = new Map();
  const shortcuts = {};
  for (const action of Object.keys(localShortcutActions)) {
    const entry = value[action];
    if (entry === null) {
      shortcuts[action] = null;
      continue;
    }
    const validated = validateLocalShortcut(entry);
    const id = shortcutIdentity(validated);
    if (used.has(id)) throw Error(`该快捷键已用于「${localShortcutActions[used.get(id)]}」。`);
    used.set(id, action);
    shortcuts[action] = validated;
  }
  return shortcuts;
}

function readLocalShortcuts(value) {
  try { return validateLocalShortcuts({ ...defaultLocalShortcuts(), ...value }); }
  catch { return defaultLocalShortcuts(); }
}

function localShortcutFromEvent(event) {
  if (event.isComposing || event.getModifierState?.('AltGraph')) return null;
  return { code: event.code, modifiers: Number(event.ctrlKey) | (Number(event.altKey) << 1) |
    (Number(event.shiftKey) << 2) | (Number(event.metaKey) << 3) };
}

function localShortcutLabel(entry) {
  if (!entry) return '未设置';
  const labels = shortcutModifierNames.filter((_, index) => entry.modifiers & (1 << index));
  const key = entry.code.replace(/^(?:Key|Digit|Arrow)/, '').replace(/^Numpad/, '小键盘 ');
  return [...labels, key].join('+');
}

function makeLocalShortcutInput(bindings, invoke) {
  const consumed = new Set();
  return {
    down(event) {
      if (event.repeat) return consumed.has(event.code);
      consumed.delete(event.code);
      const entry = localShortcutFromEvent(event);
      if (!entry) return false;
      const id = shortcutIdentity(entry);
      const available = bindings();
      const action = Object.keys(localShortcutActions).find((key) => {
        const configured = available[key];
        return configured && shortcutIdentity(configured) === id;
      });
      if (!action || !invoke(action)) return false;
      consumed.add(event.code);
      return true;
    },
    up(event) { return consumed.delete(event.code); }
  };
}

if (typeof module !== 'undefined') module.exports = { defaultLocalShortcuts, validateLocalShortcut, validateLocalShortcuts,
  readLocalShortcuts, localShortcutFromEvent, localShortcutLabel, makeLocalShortcutInput };
