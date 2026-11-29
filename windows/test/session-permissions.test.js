'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { isFileOnly, isTcpOnly, isDataOnly, sessionPermissions, hasFileOnlySdp, hasDataOnlySdp } = require('../app/session-permissions');

test('admits standalone file and tcp scopes and preserves ordinary screen scopes', () => {
  assert.deepEqual(sessionPermissions(['files']), ['files']);
  assert.equal(isFileOnly(['files']), true);
  assert.equal(isDataOnly(['files']), true);
  assert.deepEqual(sessionPermissions(['tcp']), ['tcp']);
  assert.equal(isTcpOnly(['tcp']), true);
  assert.equal(isDataOnly(['tcp']), true);
  assert.equal(isTcpOnly(['view', 'input']), false);
  assert.equal(hasDataOnlySdp, hasFileOnlySdp);
  assert.deepEqual(sessionPermissions(['files', 'view', 'input', 'files']), ['view', 'input', 'files']);
  assert.equal(isFileOnly(['view', 'files']), false);
  assert.deepEqual(sessionPermissions(['view']), ['view']);
  for (const request of [undefined, 'files', [], ['files', 'files'], ['files', 'input'], ['files', 'clipboard'],
    ['tcp', 'tcp'], ['tcp', 'view'], ['tcp', 'input'], ['view', 'sound']]) {
    assert.throws(() => sessionPermissions(request), /权限无效/);
  }
});

test('accepts a single active WebRTC data media section for standalone file sessions', () => {
  const section = 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel';
  const description = `v=0\r\n${section}\r\nc=IN IP4 0.0.0.0\r\na=sctp-port:5000\r\n`;
  assert.equal(hasFileOnlySdp(description), true);
  assert.equal(hasFileOnlySdp(description.replaceAll('\r\n', '\n')), true);
  for (const unsafe of [
    '', undefined, 'v=0', 'm=application 0 UDP/DTLS/SCTP webrtc-datachannel',
    'm=application 65536 UDP/DTLS/SCTP webrtc-datachannel',
    'm=application 9 UDP/TLS/RTP/SAVPF 96',
    description + 'm=video 0 UDP/TLS/RTP/SAVPF 96',
    description + 'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    description + '  m=VIDEO 9 UDP/TLS/RTP/SAVPF 96',
    `${description}\r${section}`,
    description + section,
  ]) assert.equal(hasFileOnlySdp(unsafe), false);
});
