'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const localShortcuts = require('../app/local-shortcuts');
const motionInput = require('../app/motion-input');

const script = new vm.Script(fs.readFileSync(path.join(__dirname, '../app/renderer.js'), 'utf8') + `
  profile = { stuns: ['stun:127.0.0.1:9'], deviceOrganization: { groups: {}, assignments: {}, favorites: [] } };
  globalThis.scheduler = {
    create: createCall,
    receiveInput: receiveReliableInput,
    schedule: scheduleDirectRestart,
    finish: finishRecovery,
    setCurrent(call) { current = call; }
  };
`, { filename: 'renderer.js' });

function harness({ repeat = true, count = 0, realDrop = false, input } = {}) {
  let now = 0;
  let nextTimer = 0;
  const timers = new Map();
  const requests = [];
  const closed = [];
  const remote = {
    async encoderPreference() { return undefined; },
    profile: () => new Promise(() => {}),
    onFileDrop() {},
    onEvent() {},
    input,
    async signal(id, kind, payload) { requests.push({ id, kind, ...payload, at: now }); return true; },
    async reportControllerFailure(id, reason) {
      assert.equal(reason, 'direct-unavailable');
      closed.push({ id, at: now });
    },
    async close(id) { closed.push({ id, at: now }); }
  };
  const element = {
    addEventListener() {}, dispatchEvent() {}, replaceChildren() {}, reset() {}, querySelector() { return this; },
    setAttribute() {}, removeAttribute() {},
    classList: { remove() {}, toggle() {} }
  };
  class FakePeerConnection {
    connectionState = 'disconnected';
    async getStats() { return new Map(); }
    async createOffer({ iceRestart }) {
      assert.equal(iceRestart, true);
      return { type: 'offer', sdp: 'synthetic' };
    }
    async setLocalDescription(description) { this.localDescription = description; }
  }
  const context = vm.createContext({
    ...localShortcuts,
    ...motionInput,
    window: { remote, addEventListener() {} },
    document: { getElementById: () => element, createElement: () => ({}), addEventListener() {} },
    performance: { now: () => now },
    setTimeout(callback, delay) { timers.set(++nextTimer, { callback, at: now + delay }); return nextTimer; },
    clearTimeout(id) { timers.delete(id); },
    setInterval() {},
    clearInterval() {},
    RTCPeerConnection: FakePeerConnection,
    Option: class {},
    CustomEvent: class {},
    isFileOnly: () => false,
    tuneVideoSdp: (sdp) => sdp,
    selectedIcePair: () => null,
    summarizeIceStats: () => null
  });
  script.runInContext(context);
  const { schedule, finish, setCurrent } = context.scheduler;
  const call = realDrop ? context.scheduler.create('qa-session', 'controller', 'qa-peer', ['view'], true) : {
    rtc: new FakePeerConnection()
  };
  Object.assign(call, {
    id: 'qa-session', role: 'controller', permissions: ['view'], connectedOnce: true, directRestart: true, establishedReported: true,
    directOnly: true, repeatDirectRestart: repeat, restartCount: count, restartStarts: []
  });
  setCurrent(call);
  return {
    call, requests, closed, timers, schedule, finish, ...context.scheduler,
    advanceTo(time) {
      assert.ok(time >= now);
      now = time;
      const running = [];
      for (const [id, timer] of timers) {
        if (timer.at > now) continue;
        timers.delete(id);
        running.push(timer.callback());
      }
      return Promise.all(running);
    }
  };
}

test('ordered host mouse and keyboard events reach the native queue without waiting for previous IPC replies', async () => {
  const forwarded = [];
  const pending = [];
  const { receiveInput, setCurrent, closed } = harness({
    input(id, event) {
      assert.equal(id, 'host');
      forwarded.push(event);
      return new Promise((resolve) => { pending.push(resolve); });
    }
  });
  const channel = { readyState: 'open', ordered: true, maxRetransmits: null, maxPacketLifeTime: null };
  const call = {
    id: 'host', role: 'host', permissions: ['view', 'input'], rtc: { connectionState: 'connected' },
    channel, directPathVerified: true, motionInput: motionInput.createMotionInput(),
    inputGeneration: 0, inputQueue: Promise.resolve()
  };
  setCurrent(call);
  const events = [
    { type: 'move', x: 0.2, y: 0.3 },
    { type: 'button', button: 0, down: true, x: 0.2, y: 0.3 },
    { type: 'move', x: 0.4, y: 0.5 },
    { type: 'key', code: 'ShiftLeft', down: true },
    { type: 'release' }
  ];
  const admitted = events.map((event) => receiveInput(call, event, JSON.stringify(event).length, channel));
  try {
    for (let step = 0; step < events.length * 4; step++) await Promise.resolve();
    assert.deepEqual(forwarded, events);
    assert.deepEqual(closed, []);
  } finally {
    for (const resolve of pending) resolve(true);
  }
  await Promise.all(admitted);
});

test('negotiated scheduler retries beyond the legacy cap at the interval and rolling boundaries', async () => {
  const { call, requests, timers, schedule, finish, advanceTo } = harness();
  const starts = [1000, 9000, 17000, 25000, 36000];
  for (const [round, expected] of starts.entries()) {
    schedule(call);
    schedule(call);
    assert.equal(timers.size, 1);
    await advanceTo(expected - 1);
    assert.equal(requests.length, round);
    await advanceTo(expected);
    assert.equal(requests.length, round + 1);
    schedule(call);
    assert.equal(timers.size, 0, 'An outstanding restart must preclude another timer');
    call.restartInProgress = false;
    finish(call);
  }
  assert.deepEqual(requests.map(({ kind, turn, restart, at }) => ({ kind, turn, restart, at })),
    starts.map((at) => ({ kind: 'offer', turn: false, restart: true, at })));
  assert.deepEqual(call.restartStarts.filter((at) => starts.at(-1) - at < 35_000), starts.slice(1));
  assert.equal(call.restartCount, 5);
});

test('legacy host stops at three restarts and recovery cancels a pending timer', async () => {
  const { call, requests, timers, schedule, finish, advanceTo } = harness({ repeat: false, count: 2 });
  schedule(call);
  assert.equal(timers.size, 1);
  finish(call);
  await advanceTo(1000);
  assert.equal(requests.length, 0);
  schedule(call);
  await advanceTo(2000);
  assert.equal(requests.length, 1);
  call.restartInProgress = false;
  finish(call);
  schedule(call);
  assert.equal(timers.size, 0);
  assert.equal(call.restartCount, 3);
});

test('a recovery and second disconnect invalidate diagnostics from the first scheduled restart', async () => {
  const { call, requests, timers, schedule, finish, advanceTo } = harness();
  let resolveStats;
  call.rtc.getStats = () => new Promise((resolve) => { resolveStats = resolve; });
  schedule(call);
  const oldRun = advanceTo(1000);
  assert.equal(typeof resolveStats, 'function');
  call.rtc.connectionState = 'connected';
  finish(call);
  call.rtc.connectionState = 'disconnected';
  schedule(call);
  resolveStats(new Map());
  await oldRun;
  assert.equal(requests.length, 0, 'A stale timer cannot send a restart after a different disconnect');
  assert.deepEqual(call.restartStarts, []);
  assert.equal(timers.size, 1);
  call.rtc.getStats = async () => new Map();
  await advanceTo(1999);
  assert.equal(requests.length, 0);
  await advanceTo(2000);
  assert.equal(requests.length, 1);
});

test('a paced disconnect keeps a full recovery timeout after the scheduled attempt', async () => {
  const { call, requests, closed, advanceTo } = harness({ count: 4, realDrop: true });
  call.restartStarts = [1000, 9000, 17000, 25000];
  await advanceTo(25000);
  call.rtc.onconnectionstatechange();
  await advanceTo(35999);
  assert.equal(requests.length, 0);
  await advanceTo(36000);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].turn, false);
  await advanceTo(47999);
  assert.deepEqual(closed, []);
  await advanceTo(48000);
  assert.deepEqual(closed, [{ id: call.id, at: 48000 }]);
});

test('late commit blocks stale clicks but a fresh gesture releases and restores pointer input', async () => {
  const sent = [];
  const { receiveInput, setCurrent, closed } = harness({
    async input(id, event) { sent.push(event.type); return true; }
  });
  const channel = { readyState: 'open', ordered: true, maxRetransmits: null, maxPacketLifeTime: null, send() {} };
  const call = {
    id: 'host', role: 'host', permissions: ['view', 'input'], rtc: { connectionState: 'connected' },
    channel, directPathVerified: true, motionInput: motionInput.createMotionInput(),
    inputGeneration: 0, inputQueue: Promise.resolve(), switchingDisplay: true
  };
  setCurrent(call);
  const send = (event) => receiveInput(call, event, JSON.stringify(event).length, channel);
  const press = { type: 'relbutton', button: 0, down: true };
  await send({ type: 'trackpad-begin', epoch: 1 });
  await send({ type: 'trackpad-commit', epoch: 1, first: 1, moves: [] });
  call.switchingDisplay = false;
  await send(press);
  await send({ type: 'trackpad-begin', epoch: 1 });
  await send(press);
  assert.deepEqual(sent, []);
  await send({ type: 'trackpad-begin', epoch: 2 });
  await send({ type: 'trackpad-commit', epoch: 2, first: 1, moves: [] });
  await send(press);
  await send({ ...press, down: false });
  assert.deepEqual(sent, ['release', 'relbutton', 'relbutton']);
  assert.deepEqual(closed, []);
});
