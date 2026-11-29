'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { candidateScope, isDirectUdpCandidate, matchesDirectOnly, partitionDescription } = require('../app/ice-candidates');
const { isDirectUdpPair, selectedIcePair } = require('../app/ice-diagnostics');

function candidate(address, type = 'host') {
  return `candidate:1 1 udp 2122260223 ${address} 50545 typ ${type}`;
}

test('filters unusable host interfaces without changing public or relay candidates', () => {
  for (const address of ['198.18.0.1', '198.19.0.2', '127.0.0.1', '169.254.1.2', '::1', '0:0:0:0:0:0:0:1',
    'fe80::200', 'fe80::200%5', '::ffff:198.18.0.1', '::ffff:c613:0001']) {
    assert.equal(candidateScope(candidate(address)), 'discard');
  }
  for (const address of ['192.168.1.5', '10.0.2.15', '172.16.0.1', 'fd12::123']) {
    assert.equal(candidateScope(candidate(address)), 'local');
  }
  for (const line of [candidate('device.local'), candidate('192.0.2.1'), candidate('2001:db8::1'),
    candidate('203.0.113.2', 'srflx'), candidate('203.0.113.3', 'relay'),
    'candidate:2 1 udp 1686052607 198.51.100.42 59834 typ srflx raddr 192.168.20.14 rport 59834',
    'candidate:3 1 udp 1686052607 198.51.100.42 59834 typ srflx raddr 0.0.0.0 rport 0',
    'candidate:4 1 udp 41885439 198.51.100.41 49160 typ relay raddr 198.18.0.1 rport 60000',
    'candidate:5 1 udp 1686052607 203.0.113.2 60583 typ srflx raddr 198.18.0.1 rport 60087',
    'candidate:6 1 udp 1686052607 203.0.113.2 60583 typ prflx raddr 198.19.0.2 rport 60087',
    'candidate:8 1 udp 1686052607 2001:db8::10 60583 typ srflx raddr fe80::5 rport 60087']) {
    assert.equal(candidateScope(line), 'other');
  }
  for (const line of [
    'candidate:7 1 udp 1686052607 198.18.0.1 60583 typ srflx raddr 192.168.20.14 rport 60087',
    candidate('::ffff:198.18.0.1', 'relay'), candidate('999.2.3.4', 'srflx')]) {
    assert.equal(candidateScope(line), 'discard');
  }
});

test('holds private SDP candidates only before authorization and keeps transport credentials intact', () => {
  const privateLine = candidate('192.168.1.2');
  const sdp = ['v=0', 'm=audio 9 UDP/TLS/RTP/SAVPF 111', 'a=mid:0', 'a=ice-ufrag:test',
    'a=fingerprint:sha-256 01:23', `a=${candidate('198.18.0.1')}`, 'm=video 9 UDP/TLS/RTP/SAVPF 96',
    'a=mid:1', `a=${privateLine}`, `a=${candidate('203.0.113.2', 'srflx')}`, 'a=end-of-candidates', ''].join('\r\n');
  const waiting = partitionDescription(sdp, true);
  assert.deepEqual(waiting.localCandidates, [{ candidate: privateLine, sdpMLineIndex: 1 }]);
  assert.doesNotMatch(waiting.sdp, /192\.168\.1\.2|198\.18\.0\.1|end-of-candidates/);
  assert.match(waiting.sdp, /a=ice-ufrag:test\r\na=fingerprint:sha-256 01:23/);
  assert.match(waiting.sdp, /203\.0\.113\.2/);
  const approved = partitionDescription(sdp, false);
  assert.match(approved.sdp, /192\.168\.1\.2/);
  assert.doesNotMatch(approved.sdp, /198\.18\.0\.1/);
  assert.deepEqual(approved.localCandidates, []);
});

test('direct mode holds private UDP candidates and filters relay, TCP, TUN and malformed records', () => {
  const host = candidate('192.168.1.3');
  const mdns = candidate('device.local');
  const srflx = candidate('203.0.113.4', 'srflx').replace(' udp ', ' UDP ');
  const prflx = candidate('2001:db8::2', 'prflx');
  const disallowed = [
    candidate('203.0.113.5', 'relay'),
    candidate('203.0.113.6').replace(' udp ', ' tcp '),
    candidate('198.18.0.1'),
    candidate('203.0.113.7').replace('50545', '65536')
  ];
  assert.ok([host, mdns, srflx, prflx].every(isDirectUdpCandidate));
  assert.ok(disallowed.every((line) => !isDirectUdpCandidate(line)));
  assert.equal(isDirectUdpCandidate(host + '\r\na=' + disallowed[0]), false);
  const header = ['m=video 9 UDP/TLS/RTP/SAVPF 96', 'a=ice-ufrag:original', 'a=fingerprint:sha-256 01:23'];
  const sdp = [...header, ...[host, mdns, srflx, prflx, ...disallowed].map((line) => 'a=' + line), ''].join('\r\n');
  const strict = partitionDescription(sdp, true, true);
  assert.deepEqual(strict.localCandidates, [{ candidate: host, sdpMLineIndex: 0 }]);
  assert.equal(strict.sdp, [...header, ...[mdns, srflx, prflx].map((line) => 'a=' + line), ''].join('\r\n'));
});

test('direct mode requires a signed true echo and verifies the transport-selected UDP pair', () => {
  assert.equal(matchesDirectOnly(true, true), true);
  assert.ok([undefined, null, false, 'true', 1].every((flag) => !matchesDirectOnly(true, flag)));
  assert.equal(matchesDirectOnly(false, undefined), true);
  assert.equal(matchesDirectOnly(false, false), true);
  assert.equal(matchesDirectOnly(false, true), false);

  const stalePair = { type: 'candidate-pair', nominated: true, state: 'succeeded' };
  const activePair = { type: 'candidate-pair', localCandidateId: 'a', remoteCandidateId: 'b' };
  const stats = new Map([['stale', stalePair]]);
  assert.equal(selectedIcePair(stats, true), undefined);
  assert.equal(selectedIcePair(stats), stalePair);
  stats.set('transport', { type: 'transport', selectedCandidatePairId: 'active' }).set('active', activePair);
  assert.equal(selectedIcePair(stats, true), activePair);

  const local = { candidateType: 'host', protocol: 'udp' };
  const remote = { candidateType: 'srflx', protocol: 'udp' };
  assert.equal(isDirectUdpPair(local, remote), true);
  assert.equal(isDirectUdpPair(local, { ...remote, candidateType: 'relay' }), false);
  assert.equal(isDirectUdpPair(local, { ...remote, protocol: 'tcp' }), false);
});
