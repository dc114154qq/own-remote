'use strict';

// Subset of UU Remote 4.49.0 (streamer.dll / libstreamer.so) production WebRTC
// field trials whose trial names and parameter keys are verified present in our
// shipped Electron 45.4.1 (Chromium 156) and Android WebRTC 144 binaries.
const defaultWebRtcFieldTrials = Object.freeze([
  Object.freeze(['WebRTC-ForceSendPlayoutDelay', 'min_ms:0,max_ms:0']),
  Object.freeze(['WebRTC-DontIncreaseDelayBasedBweInAlr', 'Disabled']),
  Object.freeze(['WebRTC-FrameDropper', 'Disabled']),
  Object.freeze(['WebRTC-VideoRateControl', 'alr_probing:true']),
  Object.freeze(['WebRTC-Bwe-AllocationProbing', 'probe_max_allocation:true']),
  Object.freeze(['WebRTC-Bwe-SafeResetOnRouteChange', 'Enabled,ack']),
  Object.freeze(['WebRTC-Pacer-FastRetransmissions', 'Enabled']),
  Object.freeze(['WebRTC-AddPacingToCongestionWindowPushback', 'Enabled']),
  Object.freeze(['WebRTC-ProbingScreenshareBwe', '1.6,6,80,95,-60,3']),
  Object.freeze(['WebRTC-KeyframeInterval', 'min_keyframe_send_interval_ms:600']),
  Object.freeze(['WebRTC-SpsPpsIdrIsH264Keyframe', 'Enabled'])
]);

function mergeWebRtcFieldTrials(existing = '', additions = defaultWebRtcFieldTrials) {
  const raw = typeof existing === 'string' ? existing.trim() : '';
  const present = new Set();
  if (raw) {
    const tokens = raw.split('/');
    for (let index = 0; index + 1 < tokens.length; index += 2) {
      if (tokens[index]) present.add(tokens[index]);
    }
  }
  const missing = [];
  for (const [name, value] of additions) {
    if (!name || !value || present.has(name)) continue;
    present.add(name);
    missing.push(`${name}/${value}/`);
  }
  if (!missing.length) return raw;
  const prefix = raw ? (raw.endsWith('/') ? raw : `${raw}/`) : '';
  return `${prefix}${missing.join('')}`;
}

module.exports = { defaultWebRtcFieldTrials, mergeWebRtcFieldTrials };
