'use strict';

const directIceCandidateTypes = new Set(['host', 'prflx', 'srflx']);
const iceCandidateTypes = new Set([...directIceCandidateTypes, 'relay']);

function classifyIceIpv4(address) {
  const parts = address.split('.');
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return;
  const [first, second, third] = parts.map(Number);
  if (first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)) {
    return { family: 'ipv4', scope: 'private' };
  }
  const special = first === 0 || first === 127 || first >= 224 ||
    (first === 100 && second >= 64 && second <= 127) || (first === 169 && second === 254) ||
    (first === 192 && ((second === 0 && (third === 0 || third === 2)) || (second === 88 && third === 99))) ||
    (first === 198 && (second === 18 || second === 19 || (second === 51 && third === 100))) ||
    (first === 203 && second === 0 && third === 113);
  return { family: 'ipv4', scope: special ? 'special' : 'public' };
}

function classifyIceAddress(address) {
  if (typeof address !== 'string') return;
  if (/^[a-z\d-]+(?:\.[a-z\d-]+)*\.local\.?$/i.test(address)) return { family: 'unknown', scope: 'mdns' };
  if (!address.includes(':')) return classifyIceIpv4(address);
  const literal = address.split('%', 1)[0];
  if (!/^[a-f\d:.]+$/i.test(literal)) return;
  let normalized;
  try { normalized = new URL(`http://[${literal}]`).hostname.slice(1, -1); } catch { return; }
  const mapped = /^::ffff:([a-f\d]+):([a-f\d]+)$/i.exec(normalized);
  if (mapped) {
    const high = parseInt(mapped[1], 16);
    const low = parseInt(mapped[2], 16);
    return classifyIceIpv4([high >> 8, high & 255, low >> 8, low & 255].join('.'));
  }
  const [firstPart, secondPart] = normalized.split(':', 2);
  const first = parseInt(firstPart, 16);
  const second = parseInt(secondPart || '0', 16);
  const privateAddress = (first >= 0xfc00 && first <= 0xfdff) || (first >= 0xfe80 && first <= 0xfebf);
  const specialAddress = (first === 0x2001 && (second <= 1 || second === 0xdb8)) || (first === 0x3fff && second < 16);
  const publicAddress = first >= 0x2000 && first <= 0x3fff && !specialAddress;
  return { family: 'ipv6', scope: privateAddress ? 'private' : publicAddress ? 'public' : 'special' };
}

function describeIceCandidate(candidate) {
  const network = classifyIceAddress(candidate.address || candidate.ip) ?? { family: 'unknown', scope: 'unknown' };
  const type = iceCandidateTypes.has(candidate.candidateType) ? candidate.candidateType : 'unknown';
  const protocol = candidate.protocol === 'udp' || candidate.protocol === 'tcp' ? candidate.protocol : 'unknown';
  return { ...network, type, protocol };
}

function pathLabel(local, remote) {
  const protocol = value => /^(udp|tcp|tls)$/i.test(value || '') ? value.toUpperCase() : '';
  const relay = [local, remote].filter(candidate => candidate?.candidateType === 'relay');
  if (relay.length) {
    const transports = [...new Set(relay.map(candidate => protocol(candidate.relayProtocol)).filter(Boolean))];
    return ['中继', transports.join('/')].filter(Boolean).join(' ');
  }
  const udpOrTcp = protocol(local?.protocol || remote?.protocol);
  const types = [local?.candidateType, remote?.candidateType];
  if (!types.every(type => directIceCandidateTypes.has(type))) return ['已连接', udpOrTcp].filter(Boolean).join(' ');

  const scopes = [local, remote].map(candidate => describeIceCandidate(candidate).scope);
  const lan = types.includes('host') && !types.includes('srflx') && scopes.every(scope => scope === 'private' || scope === 'mdns');
  const publicPair = scopes.every(scope => scope === 'public') || types.every(type => type === 'srflx');
  const label = lan ? '局域网直连' : publicPair ? '公网直连' : 'P2P 直连';
  return [label, udpOrTcp].filter(Boolean).join(' ');
}

function selectedIcePair(stats, requireTransport = false) {
  const transport = [...stats.values()].find((item) => item.type === 'transport' && item.selectedCandidatePairId);
  if (transport) return stats.get(transport.selectedCandidatePairId);
  if (requireTransport) return;
  return [...stats.values()].find((item) => item.type === 'candidate-pair' && item.nominated && item.state === 'succeeded');
}

function sampleSelectedPath(previous, pair) {
  if (!pair?.id) return { snapshot: undefined };
  const snapshot = { id: pair.id, responses: pair.responsesReceived, totalRtt: pair.totalRoundTripTime };
  const validRtt = (value) => Number.isFinite(value) && value >= 0;
  const latest = validRtt(pair.currentRoundTripTime) ? Math.round(pair.currentRoundTripTime * 1000) : undefined;
  let average;
  let samples;
  if (previous?.id === pair.id && Number.isSafeInteger(previous.responses) && previous.responses >= 0 &&
      Number.isSafeInteger(snapshot.responses) && snapshot.responses > previous.responses &&
      validRtt(previous.totalRtt) && validRtt(snapshot.totalRtt) && snapshot.totalRtt >= previous.totalRtt) {
    samples = snapshot.responses - previous.responses;
    average = Math.round((snapshot.totalRtt - previous.totalRtt) * 1000 / samples);
  }
  return { snapshot, latest, average, samples };
}

function isDirectUdpPair(local, remote) {
  return [local, remote].every((candidate) => candidate?.protocol === 'udp' &&
    directIceCandidateTypes.has(candidate.candidateType));
}

function observeIcePhase({ stats, descriptionApplied, iceState, sctpState, channelState, fileOnly,
  localCandidates, remoteCandidates, localGathered, remoteGathered, previousPairId }) {
  const dtlsStates = new Set(['new', 'connecting', 'connected', 'closed', 'failed']);
  const channelStates = new Set(['connecting', 'open', 'closing', 'closed']);
  const observations = descriptionApplied && stats ? [...stats.values()] : [];
  const selected = observations.filter((item) => item.type === 'transport' && item.selectedCandidatePairId);
  const transport = selected.length === 1 ? selected[0] : undefined;
  const pair = stats?.get(transport?.selectedCandidatePairId);
  const currentPair = pair?.type === 'candidate-pair' && transport.selectedCandidatePairId !== previousPairId;
  let selectedUdp;
  if (currentPair) {
    const left = stats.get(pair.localCandidateId);
    const right = stats.get(pair.remoteCandidateId);
    if (left?.protocol && right?.protocol && left.candidateType && right.candidateType && pair.state) {
      selectedUdp = pair.state === 'succeeded' && isDirectUdpPair(left, right);
    }
  } else if (descriptionApplied && (iceState === 'checking' || iceState === 'failed')) {
    selectedUdp = false;
  }
  const candidateObserved = (type, count, gathered) => {
    if (selectedUdp === true || count > 0 || (!previousPairId && observations.some((item) => item.type === type && item.protocol === 'udp' &&
      directIceCandidateTypes.has(item.candidateType)))) return true;
    return gathered ? false : undefined;
  };
  const local = candidateObserved('local-candidate', localCandidates, localGathered);
  const remote = candidateObserved('remote-candidate', remoteCandidates, remoteGathered);
  const dtls = currentPair && dtlsStates.has(transport.dtlsState) ? transport.dtlsState : undefined;
  const channel = channelStates.has(channelState) ? channelState : undefined;
  const channelReady = channel === 'open' && (sctpState === undefined || sctpState === 'connected');
  let phase = '阶段待确认';
  if (descriptionApplied === false) phase = '协商未确认';
  else if (local === false || remote === false) phase = '候选收集';
  else if (selectedUdp === false && local === true && remote === true) phase = 'UDP 直连检查';
  else if (selectedUdp === true && dtls && dtls !== 'connected') phase = 'DTLS 握手';
  else if (selectedUdp === true && dtls === 'connected' && channel) phase = channelReady ? '已建立' : '数据通道';
  return { phase, descriptionApplied, local, remote, selectedUdp, dtls, channel, fileOnly };
}

function describeIcePhase(phase) {
  const evidence = (value) => value === undefined ? '未知' : value ? '有' : '无';
  const negotiated = phase.descriptionApplied === undefined ? '未知' : phase.descriptionApplied ? '已确认' : '未确认';
  const dtls = { new: '未开始', connecting: '握手中', connected: '已连接', closed: '已关闭', failed: '失败' };
  const channel = { connecting: '连接中', open: '已打开', closing: '关闭中', closed: '已关闭' };
  return `ICE 阶段 · ${phase.phase}\n协商 ${negotiated} · 本机候选 ${evidence(phase.local)} · 对端候选 ${evidence(phase.remote)} · ` +
    `已选 UDP ${evidence(phase.selectedUdp)} · DTLS ${dtls[phase.dtls] || '未知'} · ` +
    `${phase.fileOnly ? '文件通道' : '控制通道'} ${channel[phase.channel] || '未知'}`;
}

function summarizeIceStats(stats, pair = selectedIcePair(stats)) {
  const empty = () => ({ candidates: 0, ipv4: 0, ipv6: 0, unknown: 0, publicIpv6: 0 });
  const local = empty();
  const remote = empty();
  const candidates = new Map();
  for (const [id, item] of stats) {
    if (item.type !== 'local-candidate' && item.type !== 'remote-candidate') continue;
    const candidate = describeIceCandidate(item);
    candidates.set(id, candidate);
    const counts = item.type === 'local-candidate' ? local : remote;
    counts.candidates++;
    counts[candidate.family]++;
    if (candidate.family === 'ipv6' && candidate.scope === 'public' && directIceCandidateTypes.has(candidate.type)) counts.publicIpv6++;
  }
  const groups = { ipv4: [], ipv6: [], publicIpv6: [], unknown: [] };
  let unclassifiedPairs = 0;
  for (const item of stats.values()) {
    if (item.type !== 'candidate-pair') continue;
    const left = candidates.get(item.localCandidateId);
    const right = candidates.get(item.remoteCandidateId);
    if ([left, right].some((candidate) => candidate?.type === 'relay' || candidate?.protocol === 'tcp')) continue;
    if (![left, right].every((candidate) => directIceCandidateTypes.has(candidate?.type)) ||
        ![left.protocol, right.protocol].includes('udp')) {
      unclassifiedPairs++;
      continue;
    }
    const family = left.family === right.family ? left.family : 'unknown';
    groups[family].push(item);
    if (family === 'ipv6' && left.scope === 'public' && right.scope === 'public') groups.publicIpv6.push(item);
  }
  const evidence = (items, key) => {
    if (items.some((item) => Number.isFinite(item[key]) && item[key] > 0)) return true;
    if (items.length && items.every((item) => item[key] === 0)) return false;
  };
  const directUdp = Object.fromEntries(Object.entries(groups).map(([family, items]) => [family, {
    pairs: items.length,
    requestsSent: evidence(items, 'requestsSent'),
    responsesReceived: evidence(items, 'responsesReceived'),
    requestsReceived: evidence(items, 'requestsReceived'),
    responsesSent: evidence(items, 'responsesSent')
  }]));
  if (!candidates.size && !pair && !unclassifiedPairs) return;
  const selected = pair && { local: candidates.get(pair.localCandidateId), remote: candidates.get(pair.remoteCandidateId) };
  return { local, remote, directUdp, unclassifiedPairs, selected };
}

function describeIceSummary(summary) {
  const families = { ipv4: 'IPv4', ipv6: 'IPv6', publicIpv6: '公网 IPv6', unknown: '地址族未知' };
  const scopes = { public: '公网', private: '私网', special: '特殊地址', mdns: 'mDNS', unknown: '范围未知' };
  const endpoints = { local: '本机', remote: '对端' };
  const evidence = (value) => value === undefined ? '未知' : value ? '有' : '无';
  const describeRoute = (item) => item ? `${families[item.family]} ${scopes[item.scope]}` : '未知';
  const lines = [];
  if (summary.selected) lines.push(`已选路径 · 本机 ${describeRoute(summary.selected.local)} · 对端 ${describeRoute(summary.selected.remote)}`);
  for (const key of ['local', 'remote']) {
    const { candidates, ipv4, ipv6, publicIpv6, unknown } = summary[key];
    lines.push(`${endpoints[key]}候选 ${candidates} 个 · IPv4 ${ipv4} · IPv6 ${ipv6}（公网直连候选 ${publicIpv6}）${unknown ? ` · 地址族未知 ${unknown}` : ''}`);
  }
  for (const [family, group] of Object.entries(summary.directUdp)) {
    if (family === 'unknown' && !group.pairs) continue;
    lines.push(`${families[family]} UDP 直连探测 · ${group.pairs} 对 · 已发请求 ${evidence(group.requestsSent)} · 收到应答 ${evidence(group.responsesReceived)} · 收到请求 ${evidence(group.requestsReceived)} · 已发应答 ${evidence(group.responsesSent)}`);
  }
  if (summary.unclassifiedPairs) lines.push(`候选对信息不完整 ${summary.unclassifiedPairs} 对`);
  return lines.join('\n');
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { pathLabel, selectedIcePair, isDirectUdpPair, summarizeIceStats, describeIceSummary, observeIcePhase, describeIcePhase,
    sampleSelectedPath };
}
