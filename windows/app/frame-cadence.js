'use strict';

function watchFrameCadence(video, belongsToCall) {
  if (typeof video.requestVideoFrameCallback !== 'function') return null;
  const samples = [];
  let callback;
  let previous;

  function sample(now, metadata) {
    if (!belongsToCall()) {
      callback = undefined;
      return;
    }
    const presented = metadata.presentationTime;
    if (Number.isFinite(presented) && (previous === undefined || presented > previous)) {
      if (previous !== undefined) samples.push({ at: now, gap: presented - previous });
      previous = presented;
      while (samples.length > 512 || samples[0]?.at < now - 2500) samples.shift();
    }
    callback = video.requestVideoFrameCallback(sample);
  }

  callback = video.requestVideoFrameCallback(sample);
  return {
    summary(now) {
      const gaps = samples.filter(({ at }) => at >= now - 2500).map(({ gap }) => gap).sort((left, right) => left - right);
      if (previous === undefined) return null;
      return { p95: gaps.length ? gaps[Math.ceil(gaps.length * .95) - 1] : undefined,
        maximum: gaps.at(-1), sinceLastFrame: Math.max(0, now - previous) };
    },
    close() {
      if (callback !== undefined) video.cancelVideoFrameCallback(callback);
      callback = undefined;
      previous = undefined;
      samples.length = 0;
    }
  };
}

if (typeof module !== 'undefined') module.exports = { watchFrameCadence };
