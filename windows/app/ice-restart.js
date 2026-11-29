'use strict';

const minimumInterval = 4_000;
const windowLength = 30_000;
const windowLimit = 4;

function admitIceRestart(admissions, now) {
  if (admissions.length && now - admissions.at(-1) < minimumInterval) return false;
  while (admissions.length && now - admissions[0] >= windowLength) admissions.shift();
  if (admissions.length >= windowLimit) return false;
  admissions.push(now);
  return true;
}

module.exports = { admitIceRestart };
