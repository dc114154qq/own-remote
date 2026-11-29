'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomBytes } = require('node:crypto');
const { readCliRequest } = require('../app/cli');

test('the local client bridge accepts only commands and canonical device IDs', () => {
  const decode = (object) => readCliRequest(JSON.stringify(object));
  const deviceId = randomBytes(32).toString('base64url');
  for (const command of ['echo', 'status', 'device-list', 'device-status', 'device-disconnect']) {
    assert.deepEqual(decode({ command }), { command });
  }
  for (const command of ['device-connect', 'device-disconnect']) {
    assert.deepEqual(decode({ command, deviceId }), { command, deviceId });
  }
  assert.equal(decode({ command: 'device-connect', deviceId: deviceId.slice(0, -1) + 'B' }), null);
  assert.equal(decode({ command: 'device-connect' }), null);
  assert.equal(decode({ command: 'device-connect', deviceId, pin: 'example' }), null);
  assert.equal(decode({ command: 'device-connect', deviceId, permissions: ['input'] }), null);
  assert.equal(decode({ command: 'device-list', deviceId }), null);
  assert.equal(decode({ command: 'device-disconnect', deviceId: null }), null);
  assert.equal(decode({ command: 'device-connect', deviceId, origin: 'https://other.invalid' }), null);
  assert.equal(decode({ command: 'terminal' }), null);
  assert.equal(readCliRequest(' '.repeat(8192) + '{"command":"echo"}'), null);
});
