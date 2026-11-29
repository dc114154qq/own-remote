'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { defaultWebRtcFieldTrials, mergeWebRtcFieldTrials } = require('../app/webrtc-field-trials');

test('default WebRTC field trials include verified low-latency and BWE probing settings without caps or unknown trials', () => {
  const merged = mergeWebRtcFieldTrials('');
  assert.ok(merged.endsWith('/'));
  assert.match(merged, /WebRTC-ForceSendPlayoutDelay\/min_ms:0,max_ms:0\//);
  assert.match(merged, /WebRTC-DontIncreaseDelayBasedBweInAlr\/Disabled\//);
  assert.match(merged, /WebRTC-FrameDropper\/Disabled\//);
  assert.match(merged, /WebRTC-VideoRateControl\/alr_probing:true\//);
  assert.match(merged, /WebRTC-Bwe-AllocationProbing\/probe_max_allocation:true\//);
  assert.match(merged, /WebRTC-Bwe-SafeResetOnRouteChange\/Enabled,ack\//);
  assert.match(merged, /WebRTC-Pacer-FastRetransmissions\/Enabled\//);
  assert.match(merged, /WebRTC-AddPacingToCongestionWindowPushback\/Enabled\//);
  assert.match(merged, /WebRTC-ProbingScreenshareBwe\/1\.6,6,80,95,-60,3\//);
  assert.match(merged, /WebRTC-KeyframeInterval\/min_keyframe_send_interval_ms:600\//);
  assert.match(merged, /WebRTC-SpsPpsIdrIsH264Keyframe\/Enabled\//);
  assert.doesNotMatch(merged, /WebRTC-PcFactoryDefaultBitrates|WebRTC-VideoPlayoutDelayZero/);
  assert.equal(defaultWebRtcFieldTrials.length, 11);
});

test('caller-specified force-fieldtrials overrides are preserved without duplicating trial names', () => {
  const custom = 'WebRTC-ForceSendPlayoutDelay/Disabled/WebRTC-FrameDropper/Enabled';
  const merged = mergeWebRtcFieldTrials(custom);
  assert.ok(merged.startsWith('WebRTC-ForceSendPlayoutDelay/Disabled/WebRTC-FrameDropper/Enabled/'));
  const names = merged.split('/').filter((_value, index, arr) => index % 2 === 0 && index + 1 < arr.length);
  assert.equal(names.length, new Set(names).size);
  assert.equal(names.filter((name) => name === 'WebRTC-ForceSendPlayoutDelay').length, 1);
  assert.equal(names.filter((name) => name === 'WebRTC-FrameDropper').length, 1);
  assert.match(merged, /WebRTC-DontIncreaseDelayBasedBweInAlr\/Disabled\//);
  assert.equal(mergeWebRtcFieldTrials(merged), merged);
});
