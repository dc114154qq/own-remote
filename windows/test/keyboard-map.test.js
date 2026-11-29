'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { makePhysicalKeyboard, validateKeyboardMap, keyboardMapLimit } = require('../app/keyboard-map');

function keyboard() {
  const events = [];
  let failures = 0;
  const device = makePhysicalKeyboard((code, down) => {
    events.push([code, down]);
    if (failures) { failures--; return false; }
    return true;
  }, () => events.push(['release']));
  return { device, events, failOnce() { failures++; } };
}

test('mapping only accepts distinct supported sources, with bounded user overrides', () => {
  assert.deepEqual(validateKeyboardMap([{ source: 'KeyA', target: 'KeyA' }]), []);
  assert.equal(validateKeyboardMap([{ source: 'KeyA', target: '__proto__' }]), null);
  assert.equal(validateKeyboardMap(Array(keyboardMapLimit + 1).fill({ source: 'KeyA', target: 'KeyB' })), null);
  assert.equal(validateKeyboardMap([{ source: 'KeyA', target: 'KeyB' }, { source: 'KeyA', target: 'F4' }]), null);
});

test('mapped and identity sources release their common destination only at the last up', () => {
  const { device, events } = keyboard();
  device.configure([{ source: 'CapsLock', target: 'ControlLeft' }]);
  assert.equal(device.down('CapsLock', false), true);
  assert.equal(device.down('ControlLeft', false), true);
  assert.equal(device.down('ControlLeft', true), true);
  assert.equal(device.up('CapsLock'), true);
  assert.equal(device.up('ControlLeft'), true);
  assert.deepEqual(events, [['ControlLeft', true], ['ControlLeft', false]]);
});

test('a held source keeps its destination across replacement and reset admits only new presses', () => {
  const { device, events } = keyboard();
  device.configure([{ source: 'KeyA', target: 'KeyB' }]);
  device.down('KeyA', false);
  device.down('KeyA', true);
  device.configure([{ source: 'KeyA', target: 'KeyC' }]);
  device.up('KeyA');
  device.down('KeyA', false);
  device.clear();
  assert.equal(device.down('KeyA', true), false);
  assert.equal(device.up('KeyA'), false);
  assert.deepEqual(events, [['KeyB', true], ['KeyB', true], ['KeyB', false], ['KeyC', true]]);
});

test('failed admission adds no owner and failed final key-up requests a full release', () => {
  const { device, events, failOnce } = keyboard();
  failOnce();
  assert.equal(device.down('KeyA', false), false);
  assert.equal(device.up('KeyA'), false);
  device.down('KeyB', false);
  device.down('KeyC', false);
  failOnce();
  assert.equal(device.up('KeyB'), true);
  assert.equal(device.up('KeyC'), false);
  assert.deepEqual(events, [['KeyA', true], ['KeyB', true], ['KeyC', true], ['KeyB', false], ['release']]);
});
