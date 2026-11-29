'use strict';

const { randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');

const derive = promisify(scrypt);
const derivationOptions = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const attemptsBeforeDelay = 3;
const firstDelayMs = 30_000;
const maxDelayMs = 15 * 60_000;

function validPassword(password, minimum = 1) {
  return typeof password === 'string' && password.length >= minimum && password.length <= 128 &&
    Buffer.byteLength(password, 'utf8') <= 256 && !/\p{Cc}|\p{Cs}/u.test(password);
}

function storedLock(value) {
  if (value === undefined || value === null) return null;
  if (value.version !== 1 || typeof value.salt !== 'string' || !/^[a-f0-9]{32}$/.test(value.salt) ||
      typeof value.verifier !== 'string' || !/^[a-f0-9]{64}$/.test(value.verifier) ||
      typeof value.locked !== 'boolean' || typeof value.autoLock !== 'boolean' ||
      !Number.isSafeInteger(value.failedAttempts) || value.failedAttempts < 0 || value.failedAttempts > 16 ||
      !Number.isSafeInteger(value.retryAt) || value.retryAt < 0) {
    throw Error('无法验证本机安全锁配置。');
  }
  return value;
}

async function passwordKey(password, salt) {
  const bytes = Buffer.from(password, 'utf8');
  try {
    return await derive(bytes, salt, 32, derivationOptions);
  } finally {
    bytes.fill(0);
  }
}

function createClientLock({ read, save, now = Date.now }) {
  let busy = false;
  const value = () => storedLock(read());

  function status() {
    const current = value();
    return {
      configured: Boolean(current),
      locked: current?.locked ?? false,
      autoLock: current?.autoLock ?? false,
      failedAttempts: current?.failedAttempts ?? 0,
      retryAt: current?.retryAt ?? 0
    };
  }

  function commit(next) {
    save(next);
    return status();
  }

  async function exclusive(operation) {
    if (busy) throw Error('正在验证安全锁，请稍候。');
    busy = true;
    try {
      return await operation();
    } finally {
      busy = false;
    }
  }

  async function verify(current, password) {
    if (!current) throw Error('请先设置安全锁密码。');
    if (current.retryAt > now()) throw Error('尝试次数过多，请稍后再试。');
    if (!validPassword(password)) throw Error('请输入有效的安全锁密码。');
    const verifier = Buffer.from(current.verifier, 'hex');
    const computed = await passwordKey(password, Buffer.from(current.salt, 'hex'));
    const matches = timingSafeEqual(computed, verifier);
    computed.fill(0);
    verifier.fill(0);
    if (!matches) {
      const failedAttempts = Math.min(16, current.failedAttempts + 1);
      const delay = failedAttempts < attemptsBeforeDelay ? 0 :
        Math.min(maxDelayMs, firstDelayMs * 2 ** (failedAttempts - attemptsBeforeDelay));
      commit({ ...current, failedAttempts, retryAt: delay ? now() + delay : 0 });
      throw Error('安全锁密码不正确。');
    }
  }

  return {
    status,
    start() {
      const current = value();
      return current?.autoLock && !current.locked ? commit({ ...current, locked: true }) : status();
    },
    configure({ currentPassword, password, autoLock, lockOnConfigure = false } = {}, signal) {
      return exclusive(async () => {
        signal?.throwIfAborted();
        const current = value();
        if (current?.locked) throw Error('请先解锁客户端。');
        if (typeof autoLock !== 'boolean') throw Error('请选择启动时的锁定设置。');
        if ((!current || password !== undefined) && !validPassword(password, 8)) {
          throw Error('安全锁密码须为 8–128 个字符，且不能包含控制字符。');
        }
        if (current) await verify(current, currentPassword);
        const next = { ...current, version: 1, autoLock, locked: !current && lockOnConfigure === true,
          failedAttempts: 0, retryAt: 0 };
        if (password !== undefined) {
          const salt = randomBytes(16);
          const verifier = await passwordKey(password, salt);
          next.salt = salt.toString('hex');
          next.verifier = verifier.toString('hex');
          verifier.fill(0);
        }
        signal?.throwIfAborted();
        return commit(next);
      });
    },
    lock() {
      return exclusive(() => {
        const current = value();
        if (!current) throw Error('请先设置安全锁密码。');
        return current.locked ? status() : commit({ ...current, locked: true });
      });
    },
    unlock(password, signal) {
      return exclusive(async () => {
        signal?.throwIfAborted();
        const current = value();
        if (!current?.locked) throw Error('客户端当前未锁定。');
        await verify(current, password);
        signal?.throwIfAborted();
        return commit({ ...current, locked: false, failedAttempts: 0, retryAt: 0 });
      });
    },
    remove(password, signal) {
      return exclusive(async () => {
        signal?.throwIfAborted();
        const current = value();
        if (current?.locked) throw Error('请先解锁客户端。');
        await verify(current, password);
        signal?.throwIfAborted();
        return commit(undefined);
      });
    }
  };
}

module.exports = { createClientLock };
