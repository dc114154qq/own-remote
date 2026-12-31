'use strict';

const LEGACY_H265_BLOCKLIST = [
  /GTX\s*[6-9]/i,
  /GT\s*[6-9]/i,
  /NVIDIA\s*QUADRO/i
];

function shouldDisableH265ForGpu(gpuNames) {
  const list = Array.isArray(gpuNames) ? gpuNames : (typeof gpuNames === 'string' ? [gpuNames] : []);
  return list.some((name) => typeof name === 'string' && LEGACY_H265_BLOCKLIST.some((pattern) => pattern.test(name)));
}

function tuneVideoSdp(sdp, startBitrateKbps = 4000, { chroma444 = false, hdr = false, disableH265 = false, preferredProfiles = [] } = {}) {
  if (typeof sdp !== 'string' || !sdp.includes('m=video ')) return sdp;
  const newline = sdp.includes('\r\n') ? '\r\n' : '\n';
  const lines = sdp.split(newline);
  const videoStart = lines.findIndex((line) => line.startsWith('m=video '));
  if (videoStart < 0) return sdp;
  let videoEnd = lines.length;
  for (let i = videoStart + 1; i < lines.length; i++) {
    if (lines[i].startsWith('m=')) {
      videoEnd = i;
      break;
    }
  }
  let section = lines.slice(videoStart, videoEnd);
  const header = section[0].split(' ');
  if (header.length <= 4) return sdp;
  let payloads = header.slice(3);

  const codecByPt = new Map();
  const fmtpByPt = new Map();
  const rtxForApt = new Map();
  for (const line of section) {
    let m = /^a=rtpmap:(\d+)\s+([A-Za-z0-9_-]+)\//i.exec(line);
    if (m) codecByPt.set(m[1], m[2].toLowerCase());
    m = /^a=fmtp:(\d+)\s+(.*)$/i.exec(line);
    if (m) {
      fmtpByPt.set(m[1], m[2]);
      const apt = /(?:^|;\s*)apt=(\d+)/i.exec(m[2]);
      if (apt) rtxForApt.set(apt[1], m[1]);
    }
  }

  if (disableH265) {
    const blockedPts = new Set();
    for (const pt of payloads) {
      const codec = codecByPt.get(pt);
      if (codec === 'h265' || codec === 'hevc') {
        blockedPts.add(pt);
        const rtx = rtxForApt.get(pt);
        if (rtx) blockedPts.add(rtx);
      }
    }
    const remaining = payloads.filter((pt) => !blockedPts.has(pt));
    const hasFallback = remaining.some((pt) => ['h264', 'vp9', 'av1', 'vp8'].includes(codecByPt.get(pt)));
    if (blockedPts.size && hasFallback) {
      payloads = remaining;
      section = [
        [...header.slice(0, 3), ...payloads].join(' '),
        ...section.slice(1).filter((line) => {
          const ptMatch = /^a=(?:rtpmap|fmtp|rtcp-fb):(\d+)\b/i.exec(line);
          return !ptMatch || !blockedPts.has(ptMatch[1]);
        })
      ];
    }
  }

  const advancedColor = chroma444 || hdr;
  const rankPts = advancedColor
    ? payloads.filter((pt) => ['h264', 'h265', 'hevc', 'vp9', 'av1', 'vp8'].includes(codecByPt.get(pt)))
    : payloads.filter((pt) => codecByPt.get(pt) === 'h264');
  if (rankPts.length) {
    const score = (pt) => {
      const codec = codecByPt.get(pt) || '';
      const fmtp = (fmtpByPt.get(pt) || '').toLowerCase();
      if (hdr) {
        if (codec === 'av1' && (fmtp.includes('profile=1') || fmtp.includes('profile=2') || !fmtp.includes('profile='))) return 0;
        if (codec === 'vp9' && (fmtp.includes('profile-id=2') || fmtp.includes('profile-id=3'))) return 1;
        if ((codec === 'h265' || codec === 'hevc') && fmtp.includes('profile-id=2')) return 2;
      }
      if (chroma444) {
        if (codec === 'vp9' && (fmtp.includes('profile-id=1') || fmtp.includes('profile-id=3'))) return 0;
        if (codec === 'av1' && (fmtp.includes('profile=1') || fmtp.includes('profile=2'))) return 1;
        if (codec === 'h264' && fmtp.includes('profile-level-id=f400')) return 2;
      }
      if (codec === 'h264') {
        const profile = preferredProfiles.findIndex(id => fmtp.includes('profile-level-id=' + id));
        if (profile >= 0 && fmtp.includes('packetization-mode=1')) return 8 + profile;
        if (fmtp.includes('packetization-mode=1') && fmtp.includes('profile-level-id=42e0')) return 10;
        if (fmtp.includes('packetization-mode=1') && fmtp.includes('profile-level-id=4200')) return 11;
        if (fmtp.includes('packetization-mode=1') && fmtp.includes('profile-level-id=4d00')) return 12;
        if (fmtp.includes('packetization-mode=1') && fmtp.includes('profile-level-id=6400')) return 13;
        if (fmtp.includes('packetization-mode=1')) return 14;
        return 15;
      }
      if (codec === 'av1') return 20;
      if (codec === 'vp9') return 30;
      if (codec === 'h265' || codec === 'hevc') return 35;
      if (codec === 'vp8') return 40;
      return 50;
    };
    const preferred = [];
    const seen = new Set();
    for (const pt of [...rankPts].sort((a, b) => score(a) - score(b))) {
      if (!seen.has(pt)) {
        preferred.push(pt);
        seen.add(pt);
      }
      const rtx = rtxForApt.get(pt);
      if (rtx && payloads.includes(rtx) && !seen.has(rtx)) {
        preferred.push(rtx);
        seen.add(rtx);
      }
    }
    for (const pt of payloads) {
      if (!seen.has(pt)) {
        preferred.push(pt);
        seen.add(pt);
      }
    }
    section[0] = [...header.slice(0, 3), ...preferred].join(' ');
  }

  const primaryVideoPts = new Set(payloads.filter((pt) => ['h264', 'h265', 'hevc', 'vp8', 'vp9', 'av1'].includes(codecByPt.get(pt))));
  const tunedSection = [];
  for (const line of section) {
    const m = /^a=fmtp:(\d+)\s+(.*)$/i.exec(line);
    if (m && primaryVideoPts.has(m[1]) && startBitrateKbps > 0) {
      let params = m[2];
      if (!/x-google-start-bitrate=/i.test(params)) params += `;x-google-start-bitrate=${startBitrateKbps}`;
      if (!/x-google-min-bitrate=/i.test(params)) params += `;x-google-min-bitrate=${Math.min(500, startBitrateKbps)}`;
      tunedSection.push(`a=fmtp:${m[1]} ${params}`);
    } else {
      tunedSection.push(line);
      const rm = /^a=rtpmap:(\d+)\s+/i.exec(line);
      if (rm && primaryVideoPts.has(rm[1]) && !fmtpByPt.has(rm[1]) && startBitrateKbps > 0) {
        tunedSection.push(`a=fmtp:${rm[1]} x-google-start-bitrate=${startBitrateKbps};x-google-min-bitrate=${Math.min(500, startBitrateKbps)}`);
      }
    }
  }

  return [...lines.slice(0, videoStart), ...tunedSection, ...lines.slice(videoEnd)].join(newline);
}

if (typeof module !== 'undefined' && module.exports) module.exports = { tuneVideoSdp, shouldDisableH265ForGpu };
else Object.assign(globalThis, { tuneVideoSdp, shouldDisableH265ForGpu });
