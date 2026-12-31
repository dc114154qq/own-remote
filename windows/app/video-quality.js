'use strict';

const qualityResolutions = new Map([[0, 0], [720, 1280], [1080, 1920], [1440, 2560], [2160, 3840]]);
const qualityFrameRates = new Set([0, 30, 60, 90, 120, 144]);
const defaultVideoFrameRate = 60;
const maxCustomBitrateKbps = 100_000;
const autoQuality = Object.freeze({ width: 0, height: 0, fps: 0, bitrateKbps: 0 });
const qualityId = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const qualityAckTimeoutMillis = 3000;
const initialCustomBitrateKbps = 30_000;
const bitrateProgressStops = [0, 19, 35, 45, 49, 50];
const bitrateMbpsStops = [1, 20, 100, 200, 400, 500];

// streamer.dll 4.49.0.6162, normal platform table. Rows are <=30, <=60, <=90, <=120, and >120 fps.
// Columns are areas below 1080p, below 1440p, below 2160p, and 2160p or higher.
const presetBitratesMbps = new Map([
  ['fast', [
    [1, 1, 1, 1],
    [1.5, 1.5, 1.5, 1.5],
    [1.5, 1.5, 1.5, 1.5],
    [1.5, 1.5, 1.5, 1.5],
    [1.5, 1.5, 1.5, 1.5]
  ]],
  ['general', [
    [3.5, 5.5, 5.5, 5.5],
    [5.5, 7.5, 7.5, 7.5],
    [6, 10, 10, 10],
    [8, 12, 12, 12],
    [10, 15, 15, 15]
  ]],
  ['hd', [
    [8, 10, 12, 12],
    [10, 14, 16, 16],
    [20, 30, 40, 40],
    [25, 35, 45, 45],
    [30, 40, 50, 50]
  ]],
  ['bluray', [
    [10, 20, 30, 40],
    [20, 30, 40, 50],
    [30, 40, 50, 60],
    [35, 45, 55, 65],
    [40, 50, 60, 70]
  ]]
]);

function presetBitrateLimit(preset, width, height, fps) {
  const rows = presetBitratesMbps.get(preset);
  if (!rows || !Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0 ||
      !Number.isFinite(fps) || fps <= 0) return undefined;
  const pixels = width * height;
  const row = [30, 60, 90, 120].filter((threshold) => fps > threshold).length;
  const column = [1920 * 1080, 2560 * 1440, 3840 * 2160].filter((threshold) => pixels >= threshold).length;
  return Math.round(rows[row][column] * 950_000);
}

function hdrFrameSize(sourceWidth, sourceHeight, height) {
  const width = qualityResolutions.get(height);
  const shortSide = Math.min(sourceWidth, sourceHeight);
  const longSide = Math.max(sourceWidth, sourceHeight);
  const scale = Math.max(1, longSide / width, shortSide / height);
  const encodedWidth = Math.floor(sourceWidth / scale / 2) * 2;
  const encodedHeight = Math.floor(sourceHeight / scale / 2) * 2;
  return { encodedWidth, encodedHeight };
}

function hdrStreamSettings(quality, sourceWidth, sourceHeight, maxHeight) {
  const fps = quality.fps || defaultVideoFrameRate;
  // Keep the pixel rate inside H.264 High 5.2 or HEVC Main 10 5.2.
  const rateLimit = fps > (quality.hdr ? 120 : 60) ? 1440 : 2160;
  const height = Math.min(quality.height || maxHeight, maxHeight, rateLimit);
  const { encodedWidth, encodedHeight } = hdrFrameSize(sourceWidth, sourceHeight, height);
  const preset = presetBitrateLimit(quality.preset, encodedWidth, encodedHeight, fps);
  const ceiling = fps > 60 ? 80_000_000 : maxHeight > 1080 ? 40_000_000 : 20_000_000;
  const automatic = fps > 60 ? presetBitrateLimit('hd', encodedWidth, encodedHeight, fps) : 12_000_000;
  const bitrate = Math.min(ceiling, preset ?? (quality.bitrateKbps ? quality.bitrateKbps * 1000 : automatic));
  return { fps, bitrate, height };
}

function verifiedQuality(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { width, height, fps, bitrateKbps, preset } = value;
  const chroma444 = value.chroma444 === true;
  const hdr = value.hdr === true;
  if (!qualityResolutions.has(height) || width !== qualityResolutions.get(height) ||
      !qualityFrameRates.has(fps) || !Number.isInteger(bitrateKbps) || bitrateKbps < 0 ||
      bitrateKbps > maxCustomBitrateKbps || bitrateKbps % 1000 !== 0 ||
      (preset !== undefined && (!presetBitratesMbps.has(preset) || bitrateKbps !== 0))) return undefined;
  const out = { width, height, fps, bitrateKbps };
  if (chroma444) out.chroma444 = true;
  if (hdr) out.hdr = true;
  if (preset !== undefined) out.preset = preset;
  return out;
}

function customBitrateCapability(value) {
  return Number.isInteger(value) && value >= 1000 && value <= 500_000 && value % 1000 === 0
    ? Math.min(value, maxCustomBitrateKbps) : undefined;
}

// GameViewer.exe 4.49.0.6162 RVA 0x889940 / 0x889a40 (0-based slider stops 0..50).
function customBitrateProgress(kbps) {
  const mbps = Math.max(1, Math.min(Math.floor(kbps / 1000), 500));
  if (mbps <= 20) return mbps - 1;
  if (mbps <= 100) return 19 + Math.floor((mbps - 20) / 5);
  if (mbps <= 200) return 35 + Math.floor((mbps - 100) / 10);
  if (mbps <= 400) return 45 + Math.floor((mbps - 200) / 50);
  return 50;
}

function customBitrateAt(progress, cap) {
  const input = Math.max(bitrateProgressStops[0], Math.min(progress, bitrateProgressStops.at(-1)));
  const end = bitrateProgressStops.findIndex((stop, index) => index > 0 && input <= stop);
  const start = end - 1;
  const mbps = bitrateMbpsStops[start] +
    Math.ceil((input - bitrateProgressStops[start]) * (bitrateMbpsStops[end] - bitrateMbpsStops[start]) /
      (bitrateProgressStops[end] - bitrateProgressStops[start]));
  return Math.min(mbps * 1000, cap);
}

function verifiedQualityPreference(value) {
  const quality = verifiedQuality(value);
  if (!quality) return undefined;
  const { lastPreset, lastCustomBitrateKbps } = value;
  if (lastPreset !== undefined) {
    if (lastPreset !== 'auto' && !presetBitratesMbps.has(lastPreset)) return undefined;
    if (!quality.bitrateKbps && lastPreset !== (quality.preset ?? 'auto')) return undefined;
    quality.lastPreset = lastPreset;
  }
  if (lastCustomBitrateKbps !== undefined) {
    if (customBitrateCapability(lastCustomBitrateKbps) !== lastCustomBitrateKbps ||
        (quality.bitrateKbps > 0 && lastCustomBitrateKbps !== quality.bitrateKbps)) return undefined;
    quality.lastCustomBitrateKbps = lastCustomBitrateKbps;
  }
  return quality;
}

function controllerQualityForHost(choice, supportsPresets, cap) {
  const { bitrateKbps, preset, ...geometry } = verifiedQuality(choice) || autoQuality;
  if (bitrateKbps > 0 && cap) return { ...geometry, bitrateKbps: Math.min(bitrateKbps, cap) };
  const requested = preset ?? (bitrateKbps > 0 ? choice?.lastPreset : undefined);
  return { ...geometry, bitrateKbps: 0, ...(supportsPresets && presetBitratesMbps.has(requested) ? { preset: requested } : {}) };
}

function usesAutoQuality(quality) {
  return !quality || (!quality.width && !quality.height && !quality.fps && !quality.bitrateKbps &&
    !quality.chroma444 && !quality.hdr && !quality.preset);
}

function automaticResolutionAfterSlowFrames(previous, sample, now) {
  const { captureFps, encodeFps, width, height, streamId } = sample;
  const shortSide = Math.min(width, height);
  if (shortSide < 1080 || !Number.isFinite(shortSide) || !streamId ||
      !Number.isFinite(captureFps) || captureFps < 48 ||
      !Number.isFinite(encodeFps) || encodeFps >= captureFps * 0.8) return null;
  const keep = previous?.streamId === streamId && previous?.shortSide === shortSide;
  if (keep && now - previous.at < 900) return previous;
  const samples = keep && now - previous.at <= 2600 ? previous.samples + 1 : 1;
  const ceiling = samples >= 3 ? (shortSide >= 1440 ? 1080 : 720) : null;
  return { streamId, shortSide, samples, at: now, ceiling };
}

function startupVideoQuality(value, { allowHdr = false } = {}) {
  const quality = verifiedQuality(value);
  if (!quality) return undefined;
  const { width, height, fps, bitrateKbps, preset } = quality;
  const hdr = allowHdr && quality.hdr;
  if (height || fps || bitrateKbps || preset || hdr) {
    return { width, height, fps, bitrateKbps, ...(preset ? { preset } : {}), ...(hdr ? { hdr: true } : {}) };
  }
}

function confirmedStartupQuality(request, response, options) {
  const expected = startupVideoQuality(request, options);
  const applied = verifiedQuality(response);
  if (expected && applied && qualityKey(expected) === qualityKey(applied)) return expected;
}

function verifiedHdrRequest(value) {
  const { request, maxHeight = 1080 } = value || {};
  if (typeof request === 'string' && /^[A-Za-z0-9_-]{22}$/.test(request) &&
      [720, 1080, 1440, 2160].includes(maxHeight)) return { request, maxHeight };
}

function videoQualityChoice(preferences, origin, peer) {
  const saved = verifiedQualityPreference(preferences?.[origin]?.[peer]);
  return usesAutoQuality(saved) && saved?.lastCustomBitrateKbps === undefined ? null : saved;
}

function updateVideoQualityChoice(preferences, origin, peer, quality) {
  const byOrigin = { ...preferences };
  const byPeer = { ...byOrigin[origin] };
  if (usesAutoQuality(quality) && quality?.lastCustomBitrateKbps === undefined) delete byPeer[peer];
  else byPeer[peer] = quality;
  if (Object.keys(byPeer).length) byOrigin[origin] = byPeer;
  else delete byOrigin[origin];
  return byOrigin;
}

function qualityKey({ width, height, fps, bitrateKbps, chroma444 = false, hdr = false, preset = '' }) {
  return `${width}/${height}/${fps}/${bitrateKbps}/${chroma444 ? 1 : 0}/${hdr ? 1 : 0}/${preset}`;
}

function inspectColorNegotiation(quality, codecInfo, { captureHdr = false, hdrDisplay = null, bitsPerColor = null } = {}) {
  if (!quality?.chroma444 && !quality?.hdr) return {};
  const mime = typeof codecInfo?.mimeType === 'string' ? codecInfo.mimeType.toLowerCase() : '';
  const fmtp = typeof codecInfo?.sdpFmtpLine === 'string' ? codecInfo.sdpFmtpLine.toLowerCase() : '';
  const codec = mime.startsWith('video/') ? mime.slice(6).toUpperCase() : '';
  const supports444 = (mime === 'video/vp9' && (fmtp.includes('profile-id=1') || fmtp.includes('profile-id=3'))) ||
    (mime === 'video/av1' && (fmtp.includes('profile=1') || fmtp.includes('profile=2'))) ||
    (mime === 'video/h264' && fmtp.includes('profile-level-id=f400')) ||
    ((mime === 'video/h265' || mime === 'video/hevc') && fmtp.includes('profile-id=4'));
  const supports10Bit = (mime === 'video/av1' && (fmtp.includes('profile=1') || fmtp.includes('profile=2') || !fmtp.includes('profile='))) ||
    (mime === 'video/vp9' && (fmtp.includes('profile-id=2') || fmtp.includes('profile-id=3'))) ||
    ((mime === 'video/h265' || mime === 'video/hevc') && fmtp.includes('profile-id=2'));
  const chroma444Active = Boolean(quality.chroma444 && supports444);
  const hdrActive = Boolean(quality.hdr && supports10Bit && captureHdr);
  const reasons = [];
  if (quality.chroma444 && !chroma444Active) {
    reasons.push(codec
      ? `4:4:4 未激活（当前编码 ${codec} 为 4:2:0，重连可按偏好协商 VP9/AV1）`
      : '4:4:4 尚未协商生效（已偏好 4:4:4 编码，重连后生效）');
  }
  if (quality.hdr && !hdrActive) {
    if (hdrDisplay === false) {
      reasons.push(`HDR 未激活（被控显示器当前未开启 Windows HDR，为 ${bitsPerColor || 8}-bit SDR）`);
    } else if (hdrDisplay === true) {
      reasons.push(`当前显示 8-bit SDR（检测到 ${bitsPerColor || 10}-bit HDR 显示器，HDR 播放链路尚未就绪）`);
    } else {
      reasons.push(supports10Bit && !captureHdr
        ? `HDR 已降级为 8-bit SDR（${codec || '高色深编码'}已优选，桌面采集链路当前为 8-bit BGRA）`
        : codec
          ? `HDR 未激活（当前编码 ${codec} 为 8-bit SDR，重连可尝试 AV1/VP9）`
          : 'HDR 尚未协商生效（当前按 8-bit SDR 传输）');
    }
  }
  return {
    ...(codec ? { codec } : {}),
    chroma444Active,
    hdrActive,
    ...(typeof hdrDisplay === 'boolean' ? { hdrDisplay } : {}),
    ...(Number.isInteger(bitsPerColor) ? { bitsPerColor } : {}),
    ...(reasons.length ? { downgradeReason: reasons.join('；') } : {})
  };
}

function formatColorFeedback(result) {
  if (!result?.quality?.chroma444 && !result?.quality?.hdr) return '';
  if (typeof result.downgradeReason === 'string' && result.downgradeReason) return result.downgradeReason;
  const active = [];
  if (result.quality.chroma444 && result.chroma444Active) active.push('4:4:4 真彩');
  if (result.quality.hdr && result.hdrActive) active.push('HDR 10-bit');
  if (!active.length) return '';
  return `${active.join(' + ')}已生效${result.codec ? `（${result.codec}）` : ''}`;
}

function makeQualityRequests() {
  let pending;
  const uncertainLegacy = new Set();
  return {
    pending: () => pending,
    begin(quality, request, manual, now, send) {
      const normalized = verifiedQuality(quality);
      const preference = verifiedQualityPreference(quality);
      if (pending || !normalized || !preference || !qualityId.test(request) ||
          !send({ type: 'quality', ...normalized, request })) return false;
      pending = { quality: normalized, request, manual, deadline: now + qualityAckTimeoutMillis };
      if (preference.lastPreset !== undefined || preference.lastCustomBitrateKbps !== undefined) pending.preference = preference;
      return true;
    },
    accept(event, now) {
      const echoed = verifiedQuality(event);
      if (!pending || !echoed || typeof event.ok !== 'boolean' || now >= pending.deadline) return undefined;
      const key = qualityKey(echoed);
      if (key !== qualityKey(pending.quality)) return undefined;
      if (event.request === undefined ? uncertainLegacy.has(key) : pending.request !== event.request) return undefined;
      const completed = pending;
      pending = undefined;
      const extra = {};
      if (typeof event.codec === 'string' && /^[A-Z0-9_-]{2,12}$/.test(event.codec)) extra.codec = event.codec;
      if (typeof event.chroma444Active === 'boolean') extra.chroma444Active = event.chroma444Active;
      if (typeof event.hdrActive === 'boolean') extra.hdrActive = event.hdrActive;
      if (typeof event.downgradeReason === 'string' && event.downgradeReason.length <= 180) {
        extra.downgradeReason = event.downgradeReason;
      }
      return { ...completed, ok: event.ok, ...extra };
    },
    cancel() {
      if (!pending) return false;
      uncertainLegacy.add(qualityKey(pending.quality));
      pending = undefined;
      return true;
    }
  };
}

if (typeof module !== 'undefined') module.exports = {
  qualityResolutions, qualityFrameRates, defaultVideoFrameRate, maxCustomBitrateKbps, autoQuality, qualityId,
  verifiedQuality, usesAutoQuality, presetBitrateLimit, hdrFrameSize, hdrStreamSettings, automaticResolutionAfterSlowFrames,
  initialCustomBitrateKbps, customBitrateCapability, customBitrateProgress, customBitrateAt,
  verifiedQualityPreference, controllerQualityForHost,
  startupVideoQuality, confirmedStartupQuality, verifiedHdrRequest, qualityKey,
  videoQualityChoice, updateVideoQualityChoice, inspectColorNegotiation, formatColorFeedback, makeQualityRequests
};
