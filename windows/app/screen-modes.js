'use strict';

const screenModeDisplayId = /^-?[0-9]{1,16}$/;
const screenModeRequestId = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const noScreenModes = Object.freeze({ display: '', current: null, original: null, modes: Object.freeze([]) });

function readScreenMode(value) {
  const { width, height } = value || {};
  if (!Number.isInteger(width) || !Number.isInteger(height)) return null;
  const smaller = Math.min(width, height);
  const larger = Math.max(width, height);
  if (smaller < 480 || smaller > 4320 || larger < 640 || larger > 7680) return null;
  return { width, height };
}

function sameScreenMode(first, second) {
  return Boolean(first && second && first.width === second.width && first.height === second.height);
}

function readScreenModeCatalog(event) {
  if (!event || !Array.isArray(event.modes) || event.modes.length > 32) return null;
  if (event.display === '' && !event.modes.length && event.current === null && event.original === null) return noScreenModes;
  if (typeof event.display !== 'string' || !screenModeDisplayId.test(event.display) || !event.modes.length) return null;
  const current = readScreenMode(event.current);
  const original = event.original === null ? null : readScreenMode(event.original);
  if (!current || (event.original !== null && !original)) return null;
  const modes = [];
  for (const raw of event.modes) {
    const mode = readScreenMode(raw);
    if (!mode || modes.some((previous) => sameScreenMode(previous, mode))) return null;
    modes.push(mode);
  }
  return { display: event.display, current, original, modes };
}

function captureMatchesScreenMode(width, height, mode) {
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 &&
    Math.abs(width * mode.height / (height * mode.width) - 1) <= 0.025;
}

function chooseAdaptiveScreenMode(modes, targetWidth, targetHeight) {
  if (!Array.isArray(modes) || !modes.length || !Number.isFinite(targetWidth) || !Number.isFinite(targetHeight) ||
      targetWidth <= 0 || targetHeight <= 0) return null;
  const targetAspect = targetWidth / targetHeight;
  const targetPixels = targetWidth * targetHeight;
  let best = null;
  let bestScore = Infinity;
  for (const mode of modes) {
    if (!readScreenMode(mode)) continue;
    const aspectDiff = Math.abs(Math.log((mode.width / mode.height) / targetAspect));
    const scaleDiff = Math.abs(Math.log((mode.width * mode.height) / targetPixels));
    const lowResPenalty = mode.width < Math.min(targetWidth, 1280) ? 0.12 : 0;
    const score = aspectDiff * 4.0 + scaleDiff * 0.28 + lowResPenalty;
    if (score < bestScore) {
      bestScore = score;
      best = mode;
    }
  }
  return best;
}

if (typeof module !== 'undefined') module.exports = {
  screenModeDisplayId, screenModeRequestId, noScreenModes, readScreenMode, sameScreenMode,
  readScreenModeCatalog, captureMatchesScreenMode, chooseAdaptiveScreenMode
};
