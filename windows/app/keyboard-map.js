'use strict';

const keyboardMapLimit = 32;
const physicalKeyGroups = [
  ['字母', Array.from({ length: 26 }, (_, index) => 'Key' + String.fromCharCode(65 + index))],
  ['数字', Array.from({ length: 10 }, (_, index) => 'Digit' + index)],
  ['功能键', Array.from({ length: 24 }, (_, index) => 'F' + (index + 1))],
  ['修饰键', ['ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'ShiftLeft', 'ShiftRight', 'MetaLeft', 'MetaRight']],
  ['编辑与导航', ['Escape', 'Tab', 'CapsLock', 'Space', 'Backspace', 'Enter', 'Insert', 'Delete', 'Home', 'End',
    'PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'ContextMenu', 'PrintScreen', 'Pause', 'ScrollLock']],
  ['标点', ['Backquote', 'Minus', 'Equal', 'BracketLeft', 'BracketRight', 'Backslash', 'IntlBackslash', 'Semicolon',
    'Quote', 'Comma', 'Period', 'Slash']],
  ['数字小键盘', ['NumLock', ...Array.from({ length: 10 }, (_, index) => 'Numpad' + index), 'NumpadEnter', 'NumpadMultiply',
    'NumpadAdd', 'NumpadSubtract', 'NumpadDecimal', 'NumpadDivide']]
];
const physicalKeyCodes = new Set(physicalKeyGroups.flatMap(([, keys]) => keys));

function validateKeyboardMap(value) {
  if (!Array.isArray(value) || value.length > keyboardMapLimit) return null;
  const rows = [];
  const sources = new Set();
  for (const row of value) {
    if (!row || !physicalKeyCodes.has(row.source) || !physicalKeyCodes.has(row.target) || sources.has(row.source)) return null;
    sources.add(row.source);
    if (row.source !== row.target) rows.push({ source: row.source, target: row.target });
  }
  return rows;
}

function makePhysicalKeyboard(send, failedRelease) {
  let mapping = new Map();
  const held = new Map();
  const targets = new Map();

  return {
    configure(rows) { mapping = new Map(rows.map(({ source, target }) => [source, target])); },
    clear() { held.clear(); targets.clear(); },
    down(source, repeat) {
      if (!physicalKeyCodes.has(source)) return false;
      const target = held.get(source);
      if (target) {
        if (repeat && targets.get(target).values().next().value === source) send(target, true);
        return true;
      }
      if (repeat) return false;
      const mapped = mapping.get(source) || source;
      const owners = targets.get(mapped);
      if (!owners && !send(mapped, true)) return false;
      if (owners) owners.add(source);
      else targets.set(mapped, new Set([source]));
      held.set(source, mapped);
      return true;
    },
    up(source) {
      const target = held.get(source);
      if (!target) return false;
      held.delete(source);
      const owners = targets.get(target);
      owners.delete(source);
      if (!owners.size) {
        targets.delete(target);
        if (!send(target, false)) {
          held.clear();
          targets.clear();
          failedRelease();
        }
      }
      return true;
    }
  };
}

if (typeof module !== 'undefined') module.exports = { makePhysicalKeyboard, validateKeyboardMap, physicalKeyGroups, keyboardMapLimit };
