'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { sampleHostVideoStats, describeHostVideo } = require('../app/host-video-stats');

function videoStats({ timestamp, frames, framesEncoded, framesSent, totalEncodeTime, limitation,
  track = 'track-1', sourceId = 'capture', streamId = 'stream', captureFps }) {
  return new Map([
    ['unrelated', { kind: 'video', type: 'outbound-rtp', id: 'unrelated', mediaSourceId: 'unrelated-source', timestamp, framesSent: 30 }],
    [sourceId, { kind: 'video', type: 'media-source', id: sourceId, timestamp: timestamp + 10,
      trackIdentifier: track, frames, framesPerSecond: captureFps }],
    [streamId, { kind: 'video', type: 'outbound-rtp', id: streamId, timestamp,
      mediaSourceId: sourceId, framesEncoded, framesSent, totalEncodeTime, qualityLimitationReason: limitation }]
  ]);
}

test('host video telemetry reports bounded interval counts and per-packet wait for the outgoing capture track', () => {
  const first = videoStats({ timestamp: 1000, frames: 31, framesEncoded: 19, framesSent: 17, totalEncodeTime: 0.1, limitation: 'none' });
  Object.assign(first.get('stream'), { packetsSent: 100, totalPacketSendDelay: 0.1 });
  const baseline = sampleHostVideoStats(first, undefined, 'track-1');
  assert.deepEqual(baseline.packet, { type: 'host-video-stats', limitation: 'none' });

  const next = videoStats({ timestamp: 2250, frames: 106, framesEncoded: 79, framesSent: 67, totalEncodeTime: 0.4, limitation: 'bandwidth' });
  Object.assign(next.get('stream'), { packetsSent: 300, totalPacketSendDelay: 0.9 });
  next.get('capture').timestamp += 250;
  const sampled = sampleHostVideoStats(next, baseline.snapshot, 'track-1');
  assert.deepEqual(sampled.packet, {
    type: 'host-video-stats', captureFps: 50, encodeFps: 48, sendFps: 40, encodeMs: 5,
    sendQueueMs: 4, limitation: 'bandwidth'
  });
  assert.match(describeHostVideo(sampled.packet), /发包平均排队 4 ms/);
  for (const [packetsSent, totalPacketSendDelay] of [[100, 0.1], [99, 0.8], [400, 0.05]]) {
    Object.assign(next.get('stream'), { packetsSent, totalPacketSendDelay });
    assert.equal(sampleHostVideoStats(next, baseline.snapshot, 'track-1').packet.sendQueueMs, undefined);
  }
});

test('host video telemetry distinguishes missing metrics, resets, changed tracks and zero frame rates', () => {
  const first = videoStats({ timestamp: 1000, frames: 120, framesEncoded: 100, framesSent: 95, totalEncodeTime: 0.5 });
  const baseline = sampleHostVideoStats(first, undefined, 'track-1');
  assert.equal(baseline.packet, undefined);

  const reset = videoStats({ timestamp: 2200, frames: 12, framesEncoded: 8, framesSent: 4, totalEncodeTime: 0.1, limitation: 'implementation name' });
  assert.equal(sampleHostVideoStats(reset, baseline.snapshot, 'track-1').packet, undefined);

  const idle = videoStats({ timestamp: 2200, frames: 120, framesEncoded: 100, framesSent: 95, limitation: 'cpu' });
  assert.deepEqual(sampleHostVideoStats(idle, baseline.snapshot, 'track-1').packet, {
    type: 'host-video-stats', captureFps: 0, encodeFps: 0, sendFps: 0, limitation: 'cpu'
  });

  const other = videoStats({ timestamp: 2200, frames: 185, framesEncoded: 160, framesSent: 151, totalEncodeTime: 0.7, track: 'track-2' });
  assert.equal(sampleHostVideoStats(other, baseline.snapshot, 'track-2').packet, undefined);
  assert.equal(sampleHostVideoStats(first, baseline.snapshot, 'track-1').packet, undefined);

  const outliers = videoStats({ timestamp: 2200, frames: 500, framesEncoded: 110, framesSent: 900, totalEncodeTime: 15 });
  assert.deepEqual(sampleHostVideoStats(outliers, baseline.snapshot, 'track-1').packet, {
    type: 'host-video-stats', encodeFps: 8
  });

  const partial = videoStats({ timestamp: 2200, captureFps: 29.97 });
  assert.deepEqual(sampleHostVideoStats(partial, baseline.snapshot, 'track-1').packet, {
    type: 'host-video-stats', captureFps: 30
  });
});
