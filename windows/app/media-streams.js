'use strict';

const audioModes = new Set(['synchronized', 'separate', 'silent']);

function activeSection(sdp, kind, primary = false) {
  const parts = sdp.split(/\r?\n(?=m=)/);
  const sections = parts.filter((part) => part.startsWith(`m=${kind} `));
  if (!sections.length || (!primary && sections.length !== 1)) return undefined;
  const lines = sections[0].split(/\r?\n/);
  const port = Number(/^m=\S+ ([1-9]\d{0,4})\s/.exec(lines[0])?.[1]);
  if (!(port > 0 && port <= 65535)) return undefined;
  const direction = /^a=(sendrecv|recvonly|sendonly|inactive)\r?$/m;
  return { lines, direction: direction.exec(sections[0])?.[1] || direction.exec(parts[0])?.[1] || 'sendrecv' };
}

function acceptsSeparateAudio(sdp, fileOnly, flag) {
  if (flag === undefined || flag === false) return true;
  if (flag !== true || fileOnly) return false;
  return receivesAudio(sdp) && ['recvonly', 'sendrecv'].includes(activeSection(sdp, 'video', true)?.direction);
}

function receivesAudio(sdp) {
  return ['recvonly', 'sendrecv'].includes(activeSection(sdp, 'audio')?.direction);
}

function hasAudioMedia(sdp) {
  return /(?:^|[\r\n])\s*m=audio\s/i.test(sdp);
}

function hasSeparateAudio(sdp) {
  const streamIds = ['audio', 'video'].map((kind) => {
    const section = activeSection(sdp, kind, kind === 'video');
    if (!['sendonly', 'sendrecv'].includes(section?.direction)) return undefined;
    // The receiver synchronizes using the first MediaStream ID on each track.
    const ids = section.lines.map((line) => /^a=msid:(\S+)\s+\S+\s*$/.exec(line)?.[1]).filter(Boolean);
    return ids.length === 1 && ids[0] !== '-' ? ids[0] : undefined;
  });
  return streamIds.every(Boolean) && streamIds[0] !== streamIds[1];
}

function validateAudioMode(mode) {
  if (!audioModes.has(mode)) throw Error('声音模式无效。');
  return mode;
}

function matchesAudioOffer(sdp, mode) {
  if (mode === 'silent') return !hasAudioMedia(sdp);
  if (mode === 'separate') return acceptsSeparateAudio(sdp, false, true);
  return receivesAudio(sdp);
}

function confirmedSeparateAudio(sdp, mode, flag) {
  if (flag !== undefined && typeof flag !== 'boolean') throw Error('对端回复的声音模式无效。');
  if (mode === 'silent' && hasAudioMedia(sdp)) throw Error('静音模式不得协商音轨。');
  if (flag === true && (mode !== 'separate' || !hasSeparateAudio(sdp))) throw Error('对端回复的低延迟声音与实际音轨不符。');
  return flag === true;
}

module.exports = { acceptsSeparateAudio, hasSeparateAudio, receivesAudio, validateAudioMode, matchesAudioOffer, confirmedSeparateAudio };
