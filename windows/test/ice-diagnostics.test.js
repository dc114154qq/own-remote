'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { pathLabel, summarizeIceStats, describeIceSummary, observeIcePhase, describeIcePhase, sampleSelectedPath } = require('../app/ice-diagnostics');

function candidate(type, address, candidateType = 'host', protocol = 'udp') {
  return { type: `${type}-candidate`, address, candidateType, protocol, port: 54321 };
}

function check(localCandidateId, remoteCandidateId, stats = {}) {
  return { type: 'candidate-pair', localCandidateId, remoteCandidateId, ...stats };
}

test('recent path RTT uses only new probe replies on the same selected pair', () => {
  const path = { id: 'selected', responsesReceived: 20, totalRoundTripTime: 1, currentRoundTripTime: 0.31 };
  const baseline = sampleSelectedPath(undefined, path);
  assert.equal(baseline.latest, 310);
  assert.equal(baseline.average, undefined);
  assert.equal(sampleSelectedPath(baseline.snapshot, path).samples, undefined);
  const more = { ...path, responsesReceived: 22, totalRoundTripTime: 1.12 };
  const next = sampleSelectedPath(baseline.snapshot, more);
  assert.equal(next.average, 60);
  assert.equal(next.samples, 2);
  assert.equal(sampleSelectedPath(baseline.snapshot, { ...more, id: 'replacement' }).average, undefined);
  assert.equal(sampleSelectedPath(baseline.snapshot, { ...more, totalRoundTripTime: 0.5 }).average, undefined);
});

test('labels public IPv6 directly connected hosts separately from UDP and TLS relays', () => {
  const local = candidate('local', '2000:ffff::32');
  const remote = candidate('remote', '2000:ffff::33');
  const relay = candidate('remote', '2000:ffff::34', 'relay');
  assert.equal(pathLabel(local, remote), '公网直连 UDP');
  assert.equal(pathLabel(local, { ...relay, relayProtocol: 'udp' }), '中继 UDP');
  assert.equal(pathLabel(local, { ...relay, relayProtocol: 'tls' }), '中继 TLS');
  assert.equal(pathLabel(local, relay), '中继');
  assert.equal(pathLabel(candidate('local', 'fd12::456'), candidate('remote', 'fd12::789', 'prflx')), '局域网直连 UDP');
  assert.equal(pathLabel(local, candidate('remote', undefined, 'prflx')), 'P2P 直连 UDP');
});

test('summarizes candidate families and direct UDP checks while retaining no raw identifiers', () => {
  const stats = new Map([
    ['local-public', candidate('local', '2000:ffff::32')],
    ['local-private', candidate('local', 'fd12::456')],
    ['local-four', candidate('local', '::ffff:198.18.0.2')],
    ['local-tcp', candidate('local', '192.168.4.2', 'host', 'tcp')],
    ['remote-public', candidate('remote', '2000:ffff::33')],
    ['remote-four', candidate('remote', '192.168.4.7', 'prflx')],
    ['remote-relay', candidate('remote', '2000:ffff::34', 'relay')],
    ['relay-pair', check('local-public', 'remote-relay', { requestsSent: 6, responsesReceived: 6, requestsReceived: 6, responsesSent: 6 })],
    ['public-pair', check('local-public', 'remote-public', { requestsSent: 4, responsesReceived: 0, requestsReceived: 0, responsesSent: 0 })],
    ['private-pair', check('local-private', 'remote-public', { requestsSent: 1 })],
    ['ipv4-pair', check('local-four', 'remote-four', { requestsSent: 5, responsesReceived: 2, requestsReceived: 3, responsesSent: 3 })],
    ['tcp-pair', check('local-tcp', 'remote-four', { requestsSent: 1, responsesReceived: 1 })],
    ['transport', { type: 'transport', selectedCandidatePairId: 'relay-pair' }]
  ]);
  const result = summarizeIceStats(stats);
  assert.deepEqual(result.local, { candidates: 4, ipv4: 2, ipv6: 2, unknown: 0, publicIpv6: 1 });
  assert.deepEqual(result.remote, { candidates: 3, ipv4: 1, ipv6: 2, unknown: 0, publicIpv6: 1 });
  assert.deepEqual(result.directUdp.ipv4, { pairs: 1, requestsSent: true, responsesReceived: true, requestsReceived: true, responsesSent: true });
  assert.deepEqual(result.directUdp.ipv6, { pairs: 2, requestsSent: true, responsesReceived: undefined, requestsReceived: undefined, responsesSent: undefined });
  assert.deepEqual(result.directUdp.publicIpv6, { pairs: 1, requestsSent: true, responsesReceived: false, requestsReceived: false, responsesSent: false });
  assert.deepEqual(result.selected, {
    local: { family: 'ipv6', scope: 'public', type: 'host', protocol: 'udp' },
    remote: { family: 'ipv6', scope: 'public', type: 'relay', protocol: 'udp' }
  });
  assert.doesNotMatch(JSON.stringify(result) + describeIceSummary(result), /240e|2600|54321|local-public|relay-pair|192\.168/);
  assert.match(describeIceSummary(result), /IPv6 UDP 直连探测 · 2 对 · 已发请求 有 · 收到应答 未知 · 收到请求 未知 · 已发应答 未知/);
  assert.match(describeIceSummary(result), /公网 IPv6 UDP 直连探测 · 1 对 · 已发请求 有 · 收到应答 无 · 收到请求 无 · 已发应答 无/);
});

test('retains explicit zero versus unknown and an available nominated pair when transport stats are absent', () => {
  assert.equal(summarizeIceStats(new Map()), undefined);
  const stats = new Map([
    ['local', candidate('local', 'host-name.local.')],
    ['remote', candidate('remote', undefined)],
    ['old', check('local', 'missing', { requestsSent: 4 })],
    ['pair', check('local', 'remote', { requestsSent: 0, responsesReceived: 0, nominated: true, state: 'succeeded' })]
  ]);
  const result = summarizeIceStats(stats);
  assert.equal(result.local.unknown, 1);
  assert.equal(result.remote.unknown, 1);
  assert.equal(result.unclassifiedPairs, 1);
  assert.equal(result.selected.local.scope, 'mdns');
  assert.equal(result.selected.remote.scope, 'unknown');
  assert.deepEqual(result.directUdp.unknown, { pairs: 1, requestsSent: false, responsesReceived: false, requestsReceived: undefined, responsesSent: undefined });
  assert.deepEqual(result.directUdp.ipv4, { pairs: 0, requestsSent: undefined, responsesReceived: undefined, requestsReceived: undefined, responsesSent: undefined });
});

function phaseStats(dtlsState, { select = true, state = 'succeeded', protocol = 'udp' } = {}) {
  return new Map([
    ['transport-secret', { type: 'transport', dtlsState, selectedCandidatePairId: select ? 'pair-secret' : undefined }],
    ['pair-secret', check('local-secret', 'remote-secret', { nominated: true, state })],
    ['local-secret', candidate('local', '192.168.4.2', 'host', protocol)],
    ['remote-secret', candidate('remote', '2000:ffff::32')]
  ]);
}

test('phase diagnostics distinguishes waiting for signed SDP, gathering, and checking UDP', () => {
  const candidates = { localCandidates: 1, remoteCandidates: 1 };
  assert.equal(observeIcePhase({ descriptionApplied: false, ...candidates }).phase, '协商未确认');
  assert.equal(observeIcePhase({ descriptionApplied: true, localCandidates: 0, localGathered: true }).phase, '候选收集');
  const checking = observeIcePhase({ descriptionApplied: true, iceState: 'checking', ...candidates });
  assert.equal(checking.phase, 'UDP 直连检查');
  assert.equal(checking.selectedUdp, false);
  assert.equal(checking.dtls, undefined);
  const missing = observeIcePhase({ descriptionApplied: true, iceState: 'connected', stats: phaseStats('connected', { select: false }) });
  assert.equal(missing.phase, '阶段待确认');
  assert.equal(missing.selectedUdp, undefined);
  assert.equal(missing.local, true);
  assert.equal(missing.remote, true);
});

test('DTLS and file data channel are only attributed to the current selected UDP transport', () => {
  const attempt = { descriptionApplied: true, iceState: 'connected', fileOnly: true, channelState: 'connecting' };
  const handshaking = observeIcePhase({ ...attempt, stats: phaseStats('connecting') });
  assert.equal(handshaking.phase, 'DTLS 握手');
  assert.match(describeIcePhase(handshaking), /已选 UDP 有 · DTLS 握手中 · 文件通道 连接中/);
  const dataConnecting = observeIcePhase({ ...attempt, stats: phaseStats('connected') });
  assert.equal(dataConnecting.phase, '数据通道');
  const established = observeIcePhase({ ...attempt, channelState: 'open', sctpState: 'connected', stats: phaseStats('connected') });
  assert.equal(established.phase, '已建立');
  assert.doesNotMatch(JSON.stringify(established) + describeIcePhase(established), /192\.168|240e|54321|secret/);
  const previous = observeIcePhase({ ...attempt, channelState: 'open', stats: phaseStats('connected'), previousPairId: 'pair-secret' });
  assert.equal(previous.phase, '阶段待确认');
  assert.equal(previous.dtls, undefined);
  const replacement = observeIcePhase({ ...attempt, localGathered: true, remoteGathered: true,
    stats: phaseStats('connecting'), previousPairId: 'superseded' });
  assert.equal(replacement.phase, 'DTLS 握手');
  assert.equal(replacement.local, true);
  assert.equal(replacement.remote, true);
  const tcp = observeIcePhase({ ...attempt, stats: phaseStats('connected', { protocol: 'tcp' }), localCandidates: 1 });
  assert.equal(tcp.phase, 'UDP 直连检查');
  assert.equal(tcp.selectedUdp, false);
});
