'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { normalizeMac, buildMagicPacket } = require('../app/wol');

test('normalizes MAC addresses and builds 102-byte Wake-on-LAN magic packet', () => {
  assert.equal(normalizeMac('aa-bb-cc-dd-ee-ff'), 'AA:BB:CC:DD:EE:FF');
  assert.equal(normalizeMac('00:00:00:00:00:00'), null);
  assert.equal(normalizeMac('FF:FF:FF:FF:FF:FF'), null);
  assert.equal(normalizeMac('not-a-mac'), null);

  const packet = buildMagicPacket('12:34:56:78:9a:bc');
  assert.equal(packet.length, 102);
  assert.deepEqual(packet.subarray(0, 6), Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]));
  for (let i = 0; i < 16; i++) {
    assert.deepEqual(packet.subarray(6 + i * 6, 12 + i * 6), Buffer.from([0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc]));
  }
});
