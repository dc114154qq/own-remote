'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { defaultLocalShortcuts, validateLocalShortcut, validateLocalShortcuts, readLocalShortcuts,
  localShortcutFromEvent, localShortcutLabel, makeLocalShortcutInput } = require('../app/local-shortcuts');

const event = (code, modifiers = 0, repeat = false) => ({ code, repeat, ctrlKey: Boolean(modifiers & 1),
  altKey: Boolean(modifiers & 2), shiftKey: Boolean(modifiers & 4), metaKey: Boolean(modifiers & 8) });

test('local shortcut options preserve defaults, explicitly disabled actions and normalized combinations', () => {
  const defaults = defaultLocalShortcuts();
  assert.equal(localShortcutLabel(defaults.mini), 'Ctrl+Alt+U');
  assert.equal(defaults.mute, null);
  const saved = validateLocalShortcuts({ ...defaults, mini: null, mute: { code: 'F8', modifiers: 0 } });
  assert.deepEqual(readLocalShortcuts(saved), saved);
  assert.equal(localShortcutLabel(saved.mute), 'F8');
  assert.deepEqual(readLocalShortcuts(undefined), defaults);
  assert.deepEqual(readLocalShortcuts({ mini: { code: 'KeyA', modifiers: 0 } }), defaults);
  assert.throws(() => validateLocalShortcuts({ ...defaults, mute: defaults.mini }), /已用于/);
  for (const [code, modifiers] of [['KeyA', 0], ['Enter', 0], ['ControlLeft', 1], ['F13', 0]]) {
    assert.throws(() => validateLocalShortcut({ code, modifiers }), /请按组合键/);
  }
  for (const [code, modifiers] of [['Tab', 2], ['F4', 2], ['KeyP', 7], ['Delete', 3], ['KeyE', 8], ['F5', 0], ['KeyI', 5]]) {
    assert.throws(() => validateLocalShortcut({ code, modifiers }), /保留/);
  }
  assert.equal(localShortcutFromEvent({ ...event('KeyU', 3), getModifierState: (key) => key === 'AltGraph' }), null);
});

test('only an executable local shortcut consumes physical down, repeat and up', () => {
  const applied = [];
  let active = false;
  let saved = defaultLocalShortcuts();
  const input = makeLocalShortcutInput(() => saved, (action) => {
    if (!active) return false;
    applied.push(action);
    return true;
  });
  assert.equal(input.down(event('KeyU', 3)), false);
  assert.equal(input.up(event('KeyU')), false);
  active = true;
  assert.equal(input.down(event('KeyU', 7)), false);
  assert.equal(input.down(event('KeyU', 3)), true);
  assert.equal(input.down(event('KeyU', 3, true)), true);
  assert.equal(input.up(event('KeyU')), true);
  assert.deepEqual(applied, ['mini']);
  assert.equal(input.down(event('KeyU', 3)), true);
  saved = { ...saved, mini: null, mute: { code: 'KeyM', modifiers: 3 } };
  assert.equal(input.up(event('KeyU')), true);
  assert.equal(input.down(event('KeyU', 3)), false);
  assert.equal(input.down(event('KeyM', 3)), true);
  assert.equal(input.up(event('KeyM')), true);
  assert.deepEqual(applied, ['mini', 'mini', 'mute']);

  saved = validateLocalShortcuts({
    ...defaultLocalShortcuts(),
    sendCad: { code: 'End', modifiers: 3 },
    taskManager: { code: 'KeyT', modifiers: 3 },
    showDesktop: { code: 'KeyD', modifiers: 3 },
    showWindows: { code: 'KeyW', modifiers: 3 },
    screenshot: { code: 'KeyS', modifiers: 3 },
  });
  assert.equal(localShortcutLabel(saved.sendCad), 'Ctrl+Alt+End');
  assert.equal(localShortcutLabel(saved.taskManager), 'Ctrl+Alt+T');
  assert.equal(localShortcutLabel(saved.showDesktop), 'Ctrl+Alt+D');
  assert.equal(localShortcutLabel(saved.showWindows), 'Ctrl+Alt+W');
  assert.equal(localShortcutLabel(saved.screenshot), 'Ctrl+Alt+S');
  for (const [code, modifiers, expected] of [
    ['End', 3, 'sendCad'],
    ['KeyT', 3, 'taskManager'],
    ['KeyD', 3, 'showDesktop'],
    ['KeyW', 3, 'showWindows'],
    ['KeyS', 3, 'screenshot'],
  ]) {
    assert.equal(input.down(event(code, modifiers)), true);
    assert.equal(input.up(event(code)), true);
    assert.equal(applied.at(-1), expected);
  }
});
