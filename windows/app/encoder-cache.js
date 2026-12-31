'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

// A successful profile is a preference, never a substitute for SDP negotiation.
function encoderCache(directory, devices, chromium) {
  const adapters = devices.map(({ active, vendorId, deviceId, driverVersion }) =>
    [active, vendorId, deviceId, driverVersion]);
  if (!adapters.some(([active, vendor, device, version]) => active && vendor && device && version)) return;
  const key = createHash('sha256').update(JSON.stringify([1, chromium, adapters])).digest('hex');
  const file = path.join(directory, 'h264-encoder.json');
  const allowed = new Set(['6400', '4d00']);
  let preferred;
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved.key === key && allowed.has(saved.profile)) preferred = saved.profile;
  } catch { /* No valid observation on this GPU yet. */ }
  return {
    preferred: () => preferred,
    record(profile, hardware) {
      if (!allowed.has(profile) || typeof hardware !== 'boolean') return;
      if (!hardware) {
        if (preferred === profile) {
          fs.rmSync(file, { force: true });
          preferred = undefined;
        }
        return;
      }
      if (preferred === profile) return;
      const temp = file + '.' + process.pid + '.tmp';
      try {
        fs.writeFileSync(temp, JSON.stringify({ key, profile }));
        fs.renameSync(temp, file);
        preferred = profile;
      } finally { fs.rmSync(temp, { force: true }); }
    }
  };
}

module.exports = { encoderCache };
