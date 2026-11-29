'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { admitIceRestart } = require('../app/ice-restart');

test('pacing is based on the most recent admitted restart, including at monotonic time zero', () => {
  const admissions = [];
  assert.equal(admitIceRestart(admissions, 0), true);
  assert.equal(admitIceRestart(admissions, 3999), false);
  assert.deepEqual(admissions, [0]);
  assert.equal(admitIceRestart(admissions, 4000), true);
  assert.equal(admitIceRestart(admissions, 7999), false);
  assert.deepEqual(admissions, [0, 4000]);
});

test('a fifth restart can be admitted only when a slot leaves the rolling window', () => {
  const admissions = [];
  for (const time of [1000, 5000, 9000, 13000]) assert.equal(admitIceRestart(admissions, time), true);
  assert.equal(admitIceRestart(admissions, 30999), false);
  assert.equal(admitIceRestart(admissions, 31000), true);
  assert.deepEqual(admissions, [5000, 9000, 13000, 31000]);
  assert.equal(admitIceRestart(admissions, 35000), true);
  assert.deepEqual(admissions, [9000, 13000, 31000, 35000]);
});

test('old restart admissions expire during an active, long-lived session', () => {
  const admissions = [0, 4000, 8000, 12000];
  assert.equal(admitIceRestart(admissions, 42000), true);
  assert.deepEqual(admissions, [42000]);
});
