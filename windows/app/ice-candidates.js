'use strict';

const { isIP } = require('node:net');

function isUnusableAddress(address) {
  if (isIP(address) === 4) {
    const [first, second] = address.split('.').map(Number);
    return first === 0 || first === 127 || (first === 169 && second === 254) ||
      (first === 198 && (second === 18 || second === 19));
  }
  if (isIP(address) === 6) {
    const expanded = new URL('http://[' + address.split('%', 1)[0] + ']/').hostname.slice(1, -1);
    const mapped = /^::ffff:([\da-f]+):([\da-f]+)$/i.exec(expanded);
    if (mapped) {
      const high = Number.parseInt(mapped[1], 16);
      const low = Number.parseInt(mapped[2], 16);
      return isUnusableAddress([high >> 8, high & 255, low >> 8, low & 255].join('.'));
    }
    const first = Number.parseInt(expanded.split(':', 1)[0], 16);
    return expanded === '::' || expanded === '::1' || (first >= 0xfe80 && first <= 0xfebf);
  }
  return true;
}

function candidateScope(candidate) {
  if (typeof candidate !== 'string') return 'other';
  const fields = candidate.trim().split(/\s+/);
  if (!fields[0]?.startsWith('candidate:') || fields[6] !== 'typ') return 'other';
  const type = fields[7];
  const address = (fields[4] || '').toLowerCase();
  // ICE checks the advertised address. raddr is metadata about its base.
  if (type === 'srflx' || type === 'prflx' || type === 'relay') return isUnusableAddress(address) ? 'discard' : 'other';
  if (type !== 'host') return 'other';
  if (address.endsWith('.local')) return 'other';
  if (isUnusableAddress(address)) return 'discard';
  if (isIP(address) === 4) {
    const [first, second] = address.split('.').map(Number);
    if (first === 10 || (first === 172 && second >= 16 && second <= 31) || (first === 192 && second === 168)) {
      return 'local';
    }
    return 'other';
  }
  if (isIP(address) === 6) {
    const first = Number.parseInt(address.split(':', 1)[0], 16);
    if (first >= 0xfc00 && first <= 0xfdff) return 'local';
    return 'other';
  }
  return 'discard';
}

function isDirectUdpCandidate(candidate) {
  if (typeof candidate !== 'string' || /[\r\n]/.test(candidate)) return false;
  const fields = candidate.trim().split(/\s+/);
  return fields[0]?.startsWith('candidate:') && fields[2]?.toLowerCase() === 'udp' &&
    fields[6] === 'typ' && ['host', 'srflx', 'prflx'].includes(fields[7]) &&
    /^\d{1,5}$/.test(fields[5]) && Number(fields[5]) > 0 && Number(fields[5]) <= 65535 &&
    candidateScope(candidate) !== 'discard';
}

function isRelayUdpCandidate(candidate) {
  if (typeof candidate !== 'string' || /[\r\n]/.test(candidate)) return false;
  const fields = candidate.trim().split(/\s+/);
  const port = Number(fields[5]);
  return fields[0]?.startsWith('candidate:') && fields[2]?.toLowerCase() === 'udp' &&
    fields[6] === 'typ' && fields[7] === 'relay' && /^\d{1,5}$/.test(fields[5]) &&
    port > 0 && port <= 65535 && candidateScope(candidate) !== 'discard';
}

function matchesDirectOnly(expected, flag) {
  return expected === true ? flag === true : flag === undefined || flag === false;
}

function partitionDescription(sdp, holdLocal, directOnly = false, relayOnly = false) {
  const localCandidates = [];
  let sdpMLineIndex = -1;
  const kept = [];
  const newline = sdp.includes('\r\n') ? '\r\n' : '\n';
  for (const line of sdp.split(newline)) {
    if (line.startsWith('m=')) sdpMLineIndex++;
    const candidate = line.startsWith('a=candidate:') ? line.slice(2) : '';
    const scope = candidateScope(candidate);
    if (scope === 'discard' || (candidate && ((directOnly && !isDirectUdpCandidate(candidate)) ||
        (relayOnly && !isRelayUdpCandidate(candidate))))) continue;
    if (scope === 'local' && holdLocal) {
      if (sdpMLineIndex >= 0 && localCandidates.length < 96) localCandidates.push({ candidate, sdpMLineIndex });
      continue;
    }
    // Let the recipient use trickle ICE after the authorization round trip.
    if (holdLocal && line === 'a=end-of-candidates') continue;
    kept.push(line);
  }
  return { sdp: kept.join(newline), localCandidates };
}

module.exports = { candidateScope, isDirectUdpCandidate, isRelayUdpCandidate, matchesDirectOnly, partitionDescription };
