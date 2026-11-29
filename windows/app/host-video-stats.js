'use strict';

const videoLimitationReasons = new Set(['none', 'cpu', 'bandwidth', 'other']);

function boundedVideoMetric(value, maximum) {
  if (Number.isFinite(value) && value >= 0 && value <= maximum) return Math.round(value);
}

function videoSampleSeconds(current, previous) {
  if (!current || !previous || current.id !== previous.id) return;
  const seconds = (current.timestamp - previous.timestamp) / 1000;
  if (seconds > 0 && seconds <= 4) return seconds;
}

function videoCounterDelta(current, previous, field) {
  const before = previous?.[field];
  const after = current?.[field];
  if (Number.isFinite(before) && before >= 0 && Number.isFinite(after) && after >= before) return after - before;
}

function sampleHostVideoStats(stats, previous, trackId) {
  const video = [...stats.values()].filter((item) => item.kind === 'video');
  let capture = video.find((item) => item.type === 'media-source' && item.trackIdentifier === trackId);
  const streams = video.filter((item) => item.type === 'outbound-rtp' && item.active !== false &&
    (Number.isFinite(item.framesEncoded) || Number.isFinite(item.framesSent) || videoLimitationReasons.has(item.qualityLimitationReason)));
  let outbound = capture && streams.find((item) => item.mediaSourceId === capture.id);
  if (!outbound && streams.length === 1) {
    const [stream] = streams;
    const linked = stats.get(stream.mediaSourceId);
    if ((!stream.mediaSourceId || !capture || stream.mediaSourceId === capture.id) &&
        (!linked?.trackIdentifier || linked.trackIdentifier === trackId)) {
      outbound = stream;
      if (!capture && linked?.type === 'media-source' && linked.kind === 'video') capture = linked;
    }
  }

  const last = previous?.trackId === trackId ? previous : undefined;
  const captureSeconds = videoSampleSeconds(capture, last?.capture);
  const outboundSeconds = videoSampleSeconds(outbound, last?.outbound);
  const captureFrames = videoCounterDelta(capture, last?.capture, 'frames');
  const encodedFrames = videoCounterDelta(outbound, last?.outbound, 'framesEncoded');
  const sentFrames = videoCounterDelta(outbound, last?.outbound, 'framesSent');
  const encodeSeconds = videoCounterDelta(outbound, last?.outbound, 'totalEncodeTime');
  const sentPackets = videoCounterDelta(outbound, last?.outbound, 'packetsSent');
  const sendQueueSeconds = videoCounterDelta(outbound, last?.outbound, 'totalPacketSendDelay');
  const values = {
    captureFps: boundedVideoMetric(Number.isFinite(capture?.frames) ? captureFrames / captureSeconds : capture?.framesPerSecond, 240),
    encodeFps: boundedVideoMetric(encodedFrames / outboundSeconds, 240),
    sendFps: boundedVideoMetric(sentFrames / outboundSeconds, 240),
    encodeMs: outboundSeconds && encodedFrames > 0 ? boundedVideoMetric(encodeSeconds * 1000 / encodedFrames, 1000) : undefined,
    sendQueueMs: outboundSeconds && sentPackets > 0 ? boundedVideoMetric(sendQueueSeconds * 1000 / sentPackets, 1000) : undefined,
    limitation: videoLimitationReasons.has(outbound?.qualityLimitationReason) ? outbound.qualityLimitationReason : undefined
  };
  const fields = Object.entries(values).filter(([, value]) => value !== undefined);
  return {
    snapshot: { trackId, capture, outbound },
    packet: fields.length ? { type: 'host-video-stats', ...Object.fromEntries(fields) } : undefined
  };
}

function describeHostVideo(packet) {
  const text = [
    ['captureFps', '采集', 'fps', 240], ['encodeFps', '编码', 'fps', 240],
    ['sendFps', '发送', 'fps', 240], ['encodeMs', '编码耗时', 'ms', 1000],
    ['sendQueueMs', '发包平均排队', 'ms', 1000]
  ].flatMap(([key, label, unit, max]) => {
    const value = packet?.[key];
    return Number.isInteger(value) && value >= 0 && value <= max ? [`${label} ${value} ${unit}`] : [];
  });
  if (videoLimitationReasons.has(packet?.limitation)) {
    const label = { none: '无', cpu: 'CPU', bandwidth: '带宽', other: '其他' }[packet.limitation];
    text.push(`受限 ${label}`);
  }
  return text.join(' · ');
}

if (typeof module !== 'undefined' && module.exports) module.exports = { sampleHostVideoStats, describeHostVideo };
