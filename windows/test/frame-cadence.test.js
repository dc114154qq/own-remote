'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { watchFrameCadence } = require('../app/frame-cadence');

test('frame cadence uses submit timestamps, ages out intervals, and cancels on source change', () => {
  const pending = new Map();
  let next = 0;
  let active = true;
  const video = {
    requestVideoFrameCallback(callback) { pending.set(++next, callback); return next; },
    cancelVideoFrameCallback(id) { pending.delete(id); }
  };
  const tracker = watchFrameCadence(video, () => active);
  function frame(callbackAt, presentedAt) {
    const callback = pending.get(next);
    pending.delete(next);
    callback(callbackAt, { presentationTime: presentedAt });
  }

  assert.equal(tracker.summary(10), null);
  frame(20, 16);
  frame(52, 33);
  frame(66, 64);
  assert.deepEqual(tracker.summary(77), { p95: 31, maximum: 31, sinceLastFrame: 13 });
  assert.deepEqual(tracker.summary(2600), { p95: undefined, maximum: undefined, sinceLastFrame: 2536 });
  active = false;
  frame(2610, 2600);
  assert.equal(pending.size, 0);
  tracker.close();
  assert.equal(tracker.summary(2610), null);
});
