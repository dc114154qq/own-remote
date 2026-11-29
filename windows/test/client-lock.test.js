'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createClientLock } = require('../app/client-lock');

const password = '测试安全锁密码-abcd';

function fixture() {
  let stored;
  let time = 1_000;
  let failure;
  const service = () => createClientLock({
    read: () => stored,
    save: (next) => {
      if (failure) throw failure;
      stored = next;
    },
    now: () => time
  });
  return { service, saved: () => stored, setTime: (value) => { time = value; },
    failSave: (error) => { failure = error; } };
}

test('the local lock keeps only a salted verifier and preserves manual and startup lock across launches', async () => {
  const state = fixture();
  const lock = state.service();
  assert.equal(lock.start().configured, false);
  await assert.rejects(lock.configure({ password: 'short', autoLock: false }), /8–128/);
  const configured = await lock.configure({ password, autoLock: false });
  assert.deepEqual(configured, { configured: true, locked: false, autoLock: false, failedAttempts: 0, retryAt: 0 });
  assert.match(state.saved().salt, /^[a-f0-9]{32}$/);
  assert.match(state.saved().verifier, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(state.saved()).includes(password));
  await lock.lock();
  assert.equal(state.service().start().locked, true);
  await assert.rejects(lock.remove(password), /先解锁/);
  await lock.unlock(password);
  assert.equal(state.service().start().locked, false);
  const salt = state.saved().salt;
  await lock.configure({ currentPassword: password, autoLock: true });
  assert.equal(state.saved().salt, salt);
  assert.equal(state.service().start().locked, true);
  await lock.unlock(password);
  await lock.configure({ currentPassword: password, password: '更换安全锁口令-abcd', autoLock: false });
  assert.notEqual(state.saved().salt, salt);
  await assert.rejects(lock.remove(password), /不正确/);
  assert.equal((await lock.remove('更换安全锁口令-abcd')).configured, false);
});

test('wrong attempts and cooldown survive a process restart, including later backoff', async () => {
  const state = fixture();
  const lock = state.service();
  await lock.configure({ password, autoLock: false });
  await lock.lock();
  for (let count = 1; count <= 3; count++) {
    await assert.rejects(lock.unlock('incorrect'), /不正确/);
    assert.equal(lock.status().failedAttempts, count);
  }
  assert.equal(lock.status().retryAt, 31_000);
  const restart = state.service();
  await assert.rejects(restart.unlock(password), /稍后/);
  assert.equal(restart.status().failedAttempts, 3);
  state.setTime(31_001);
  await assert.rejects(restart.unlock('incorrect'), /不正确/);
  assert.equal(restart.status().retryAt, 91_001);
  state.setTime(91_002);
  assert.equal((await restart.unlock(password)).locked, false);
  assert.equal(restart.status().failedAttempts, 0);
  assert.equal(restart.status().retryAt, 0);
});

test('overlapping password work and a failed profile write cannot leave an unlocked state', async () => {
  const state = fixture();
  const lock = state.service();
  await lock.configure({ password, autoLock: false });
  await lock.lock();
  state.failSave(Error('write unavailable'));
  const verification = lock.unlock(password);
  await assert.rejects(lock.unlock(password), /正在验证/);
  await assert.rejects(verification, /write unavailable/);
  assert.equal(lock.status().locked, true);
  assert.equal(state.service().start().locked, true);
});

test('closing the protected password prompt cancels an unlock in progress', async () => {
  const state = fixture();
  const lock = state.service();
  await lock.configure({ password, autoLock: false });
  await lock.lock();
  const prompt = new AbortController();
  const verification = lock.unlock(password, prompt.signal);
  prompt.abort();
  await assert.rejects(verification, { name: 'AbortError' });
  assert.equal(lock.status().locked, true);
  assert.equal((await lock.unlock(password)).locked, false);
});

test('first-time save-and-lock is committed atomically', async () => {
  const state = fixture();
  state.failSave(Error('write unavailable'));
  const lock = state.service();
  await assert.rejects(lock.configure({ password, autoLock: false, lockOnConfigure: true }), /write unavailable/);
  assert.equal(lock.status().configured, false);
  state.failSave(undefined);
  assert.equal((await lock.configure({ password, autoLock: false, lockOnConfigure: true })).locked, true);
  assert.equal(state.service().start().locked, true);
});
