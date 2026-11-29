'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createMotionInput, createPointerMotion, isMotionChannel, isMotionControl } = require('../app/motion-input');

const point = (epoch, seq, x = 0.4, y = 0.6) => ({ epoch, seq, x, y });

test('separates unordered hover from the fully reliable control carrying fences', () => {
  const channel = { label: 'motion', ordered: false, maxRetransmits: 0, maxPacketLifeTime: null, protocol: '' };
  assert.equal(isMotionChannel(channel), true);
  for (const alteration of [{ label: 'input' }, { ordered: true }, { maxRetransmits: null },
    { maxRetransmits: 1 }, { maxPacketLifeTime: 0 }, { protocol: 'unknown' }]) {
    assert.equal(isMotionChannel({ ...channel, ...alteration }), false);
  }
  const control = { readyState: 'open', ordered: true, maxRetransmits: null, maxPacketLifeTime: null };
  assert.equal(isMotionControl(control), true);
  assert.equal(isMotionControl({ ...control, ordered: false }), false);
  assert.equal(isMotionControl({ ...control, maxRetransmits: 0 }), false);
  assert.equal(isMotionControl({ ...control, maxPacketLifeTime: 5 }), false);
});

test('accepts only newer bounded absolute moves behind the current acknowledged fence', () => {
  const motion = createMotionInput();
  assert.equal(motion.move(point(0, 1)), undefined);
  assert.equal(motion.fence(2), false);
  assert.equal(motion.fence(1), true);
  assert.equal(motion.move(point(2, 1)), undefined);
  assert.equal(motion.move(point(0, 1)), undefined);
  assert.equal(motion.move(point(1, 0)), undefined);
  assert.equal(motion.move(point(1, 2 ** 31)), undefined);
  assert.equal(motion.move(point(1, 3, -0.1)), undefined);
  assert.equal(motion.move(point(1, 3, 0.4, Infinity)), undefined);
  assert.deepEqual(motion.move(point(1, 3)), { type: 'move', x: 0.4, y: 0.6 });
  assert.equal(motion.move(point(1, 2)), undefined);
  assert.equal(motion.move(point(1, 3)), undefined);
  assert.deepEqual(motion.move(point(1, 4, 0, 1)), { type: 'move', x: 0, y: 1 });
});

test('mouse drag and ordering-sensitive reliable input block the hover path', () => {
  const motion = createMotionInput();
  assert.equal(motion.fence(1), true);
  motion.reliable({ type: 'button', button: 0, down: true });
  assert.equal(motion.move(point(1, 9)), undefined);
  assert.equal(motion.fence(2), true);
  assert.equal(motion.move(point(2, 1)), undefined);
  motion.reliable({ type: 'relbutton', button: 2, down: true });
  motion.reliable({ type: 'button', button: 0, down: false });
  assert.equal(motion.fence(3), true);
  assert.equal(motion.move(point(3, 1)), undefined);
  motion.reliable({ type: 'relbutton', button: 2, down: false });
  assert.equal(motion.move(point(3, 5)), undefined);
  assert.equal(motion.fence(4), true);
  assert.ok(motion.move(point(4, 1)));
  let epoch = 4;
  for (const type of ['move', 'trackmove', 'relmove', 'wheel', 'release']) {
    assert.ok(motion.move(point(epoch, 2)));
    motion.reliable({ type });
    assert.equal(motion.move(point(epoch, 3)), undefined);
    assert.equal(motion.fence(++epoch), true);
  }
});

test('keyboard messages do not block independent pointer hover', () => {
  const motion = createMotionInput();
  assert.equal(motion.fence(1), true);
  for (const [index, type] of ['chord', 'key', 'text'].entries()) {
    motion.reliable({ type });
    assert.ok(motion.move(point(1, index + 1)));
  }
});

test('disconnect revokes current-epoch packets and releases held state before recovery', () => {
  const motion = createMotionInput();
  assert.equal(motion.fence(1), true);
  motion.reliable({ type: 'button', button: 0, down: true });
  motion.suspend(true);
  assert.equal(motion.fence(1), false);
  assert.equal(motion.move(point(1, 100)), undefined);
  assert.equal(motion.fence(2), true);
  assert.deepEqual(motion.move(point(2, 1)), { type: 'move', x: 0.4, y: 0.6 });
});

function pointerFixture() {
  let time = 0;
  const timers = new Set();
  const ordered = [];
  const unordered = [];
  const channel = { readyState: 'open', bufferedAmount: 0, send: (data) => unordered.push(JSON.parse(data)) };
  const fixture = { congested: false, ordered, unordered, channel };
  fixture.sender = createPointerMotion({
    canSend: () => true,
    send: (packet, force) => {
      if (fixture.congested && !force) return false;
      ordered.push(packet);
      return true;
    },
    release: () => ordered.push({ type: 'release' }),
    motionChannel: () => channel,
    now: () => time,
    schedule: (callback, delay) => {
      const timer = { callback, at: time + delay };
      timers.add(timer);
      return timer;
    },
    cancel: (timer) => timers.delete(timer),
  });
  fixture.advance = (delay) => {
    const until = time + delay;
    for (;;) {
      const timer = [...timers].sort((a, b) => a.at - b.at)[0];
      if (!timer || timer.at > until) break;
      time = timer.at;
      timer.callback();
    }
    time = until;
  };
  return fixture;
}

test('controller sends the leading hover immediately and admits the latest point only after the current fence', () => {
  const { sender, ordered, unordered, channel, advance } = pointerFixture();
  sender.move({ x: 0.2, y: 0.5 }, true);
  assert.deepEqual(ordered, [{ type: 'move', x: 0.2, y: 0.5 }, { type: 'motion-fence', epoch: 1 }]);
  sender.move({ x: 0.3, y: 0.5 }, true);
  advance(15);
  sender.move({ x: 0.4, y: 0.5 }, true);
  sender.acknowledge(2);
  assert.deepEqual(unordered, []);
  sender.acknowledge(1);
  assert.deepEqual(unordered, [point(1, 1, 0.4, 0.5)]);
  channel.bufferedAmount = 3000;
  sender.move({ x: 0.5, y: 0.5 }, true);
  advance(30);
  assert.deepEqual(unordered, [point(1, 1, 0.4, 0.5)]);
  channel.bufferedAmount = 0;
  advance(10);
  assert.deepEqual(unordered.at(-1), point(1, 2, 0.5, 0.5));
  sender.move({ x: 0.55, y: 0.5 }, true);
  sender.clear();
  sender.move({ x: 0.6, y: 0.5 }, false);
  advance(10);
  sender.acknowledge(1);
  assert.deepEqual(ordered.at(-1), { type: 'move', x: 0.6, y: 0.5 });
  assert.equal(unordered.length, 2);
  sender.move({ x: 0.7, y: 0.5 }, true);
  advance(10);
  assert.deepEqual(ordered.at(-1), { type: 'motion-fence', epoch: 2 });
});

test('controller sends a congested trailing point when space returns, including when the fence times out', () => {
  const fixture = pointerFixture();
  const { sender, ordered, unordered, advance } = fixture;
  sender.move({ x: 0.1, y: 0.5 }, true);
  sender.move({ x: 0.2, y: 0.5 }, true);
  fixture.congested = true;
  advance(510);
  sender.acknowledge(1);
  assert.deepEqual(unordered, []);
  fixture.congested = false;
  advance(10);
  assert.deepEqual(ordered.at(-1), { type: 'move', x: 0.2, y: 0.5 });
  sender.move({ x: 0.3, y: 0.5 }, true);
  advance(10);
  assert.deepEqual(ordered.at(-1), { type: 'move', x: 0.3, y: 0.5 });
  advance(2000);
  sender.move({ x: 0.4, y: 0.5 }, true);
  assert.deepEqual(ordered.at(-1), { type: 'motion-fence', epoch: 2 });
});

test('relative motion combines deltas and flushes bounded packets before a button action', () => {
  const fixture = pointerFixture();
  const { sender, ordered, advance } = fixture;
  fixture.channel.readyState = 'closed';
  sender.relative(5, 7);
  sender.relative(1500, -3);
  sender.relative(900, 2);
  assert.deepEqual(ordered, [{ type: 'relmove', dx: 5, dy: 7 }]);
  fixture.congested = true;
  advance(20);
  assert.equal(sender.flushRelative(), true);
  sender.clear();
  ordered.push({ type: 'relbutton', button: 0, down: true });
  advance(20);
  assert.deepEqual(ordered.slice(1), [
    { type: 'relmove', dx: 2000, dy: -1 },
    { type: 'relmove', dx: 400, dy: 0 },
    { type: 'relbutton', button: 0, down: true },
  ]);
});

const track = (epoch, first, ...moves) => ({ epoch, first, moves });

test('trackpad advances only admitted contiguous motion through loss and overlap', () => {
  const motion = createMotionInput();
  const a = [120, -4], b = [2000, 1], c = [-4, -3], d = [0, 1];
  assert.equal(motion.beginTrackpad(2), false);
  assert.equal(motion.beginTrackpad(1), true);
  assert.equal(motion.trackpadRange(track(1, 2, b), false), undefined);
  const first = motion.trackpadRange(track(1, 1, a, b), false);
  assert.deepEqual(first, { epoch: 1, seq: 2, moves: [a, b] });
  assert.equal(motion.trackpadRange(track(1, 3, c), false), undefined);
  assert.equal(motion.admitTrackpad(first), true);
  assert.deepEqual(motion.trackpadRange(track(1, 1, a), false).moves, []);
  const overlap = motion.trackpadRange(track(1, 2, b, c), false);
  assert.deepEqual(overlap.moves, [c]);
  assert.equal(motion.admitTrackpad(overlap), true);
  assert.equal(motion.trackpadRange(track(1, 5, d), true), undefined);
  const commit = track(1, 3, c, d);
  const completed = motion.trackpadRange(commit, true);
  assert.deepEqual(completed.moves, [d]);
  assert.equal(motion.admitTrackpad(completed), true);
  assert.equal(motion.trackpadCommitState(commit), 'duplicate');
  assert.equal(motion.trackpadRange(track(1, 4, d), false), undefined);
});

test('trackpad strictly bounds packets and accepts only a contiguous empty commit', () => {
  const motion = createMotionInput();
  assert.equal(motion.beginTrackpad(1), true);
  for (const packet of [track(1, 0, [1, 0]), track(1, 1, [2001, 0]), track(1, 1, [1.5, 0]),
    track(1, 1, [1, 0, 0]), track(1, 1, [0, 0]), track(1, 1, [1, null]),
    track(1, 1, ...Array.from({ length: 17 }, () => [1, 0])), track(2, 1, [1, 0])]) {
    assert.equal(motion.trackpadRange(packet, true), undefined);
  }
  assert.equal(motion.trackpadRange(track(1, 1), false), undefined);
  assert.equal(motion.trackpadRange(track(1, 2), true), undefined);
  assert.equal(motion.admitTrackpad(motion.trackpadRange(track(1, 1), true)), true);
  assert.equal(motion.trackpadCommitState(track(1, 1)), 'duplicate');
});

test('trackpad is exclusive of hover and invalidated by held buttons or recovery', () => {
  const motion = createMotionInput();
  assert.equal(motion.fence(1), true);
  assert.equal(motion.beginTrackpad(1), true);
  assert.equal(motion.move(point(1, 1)), undefined);
  assert.equal(motion.beginTrackpad(2), false);
  assert.equal(motion.fence(2), false);
  const inFlight = motion.trackpadRange(track(1, 1, [-4, -3]), false);
  motion.reliable({ type: 'relbutton', button: 0, down: true });
  assert.equal(motion.beginTrackpad(2), false);
  assert.equal(motion.admitTrackpad(inFlight), false);
  assert.equal(motion.trackpadCommitState(track(1, 1, [-4, -3])), 'stale');
  motion.suspend(true);
  assert.equal(motion.beginTrackpad(2), true);
  assert.equal(motion.trackpadCommitState(track(1, 1)), 'stale');
  assert.equal(motion.admitTrackpad(motion.trackpadRange(track(2, 1), true)), true);
  motion.skipHoverFence(2);
  assert.equal(motion.fence(3), true);
  assert.ok(motion.move(point(3, 1)));
});

test('release permits the first newer epoch after an ICE interruption that dropped fences', () => {
  const motion = createMotionInput();
  assert.equal(motion.beginTrackpad(1), true);
  assert.equal(motion.fence(1), false);
  motion.suspend(true);
  motion.skipTrackpadBegin(2);
  assert.equal(motion.trackpadRange(track(2, 1, [1, 0]), false), undefined);
  assert.equal(motion.trackpadCommitState(track(1, 1)), 'stale');
  assert.equal(motion.beginTrackpad(5), true);
  assert.equal(motion.admitTrackpad(motion.trackpadRange(track(5, 1), true)), true);
  assert.equal(motion.beginTrackpad(7), false);
  assert.equal(motion.fence(4), true);
  assert.equal(motion.fence(6), false);
});
