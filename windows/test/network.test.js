'use strict';

const assert = require('node:assert/strict');
const dns = require('node:dns');
const { test } = require('node:test');
const { requestOptions, stunServers } = require('../app/network');

const origin = 'https://signal.example.com:9443';
const fallbackIPv4 = '203.0.113.16';
const environment = { OWN_REMOTE_SIGNAL_ORIGIN: origin, OWN_REMOTE_SIGNAL_IPV4: fallbackIPv4 };
const { hostname } = new URL(origin);
const { lookup } = requestOptions(origin, environment);

test('fresh clients have no implicit STUN or DNS fallback and derive STUN from their configured server', () => {
  assert.deepEqual(stunServers(''), []);
  assert.deepEqual(stunServers(origin), ['stun:signal.example.com:3478']);
  assert.deepEqual(stunServers('https://[2001:db8::1]:9443'), ['stun:[2001:db8::1]:3478']);
  assert.deepEqual(requestOptions(origin, {}), {});
});

function resolve(options, target = hostname) {
  return new Promise((resolve, reject) => {
    lookup(target, options, (error, value, family) => {
      if (error) reject(error);
      else resolve(options.all ? value : { address: value, family });
    });
  });
}

test('uses the configured signaling server IP for temporary DNS errors and fake-IP answers', async t => {
  const fallback = { address: fallbackIPv4, family: 4 };
  let error;
  const injected = t.mock.method(dns, 'lookup', (_host, opts, cb) => {
    assert.equal(opts.all, true);
    cb(error, error ? undefined : [{ address: '198.18.5.10', family: 4 }]);
  });
  assert.deepEqual(await resolve({ all: true }), [fallback]);
  error = Object.assign(new Error('temporary DNS failure'), { code: 'EAI_AGAIN' });
  assert.deepEqual(await resolve({ family: 4 }), fallback);
  await assert.rejects(resolve({ family: 6 }), { code: 'EAI_AGAIN' });
  assert.equal(injected.mock.callCount(), 3);
});

test('preserves real DNS answers and limits the fallback to the configured origin and hostname', async t => {
  const real = { address: '203.0.113.17', family: 4 };
  const notFound = Object.assign(new Error('DNS answer missing'), { code: 'ENOTFOUND' });
  t.mock.method(dns, 'lookup', (host, _opts, cb) => {
    if (host !== hostname) cb(notFound);
    else cb(null, [{ address: '::ffff:198.19.0.8', family: 6 }, real]);
  });
  assert.deepEqual(await resolve({ all: true }), [real]);
  await assert.rejects(resolve({}, 'different.example'), { code: 'ENOTFOUND' });
  assert.deepEqual(requestOptions('https://different.example:9443', environment), {});
  assert.deepEqual(requestOptions('https://' + hostname + ':8443', environment), {});
});

test('bounds delayed default IPv4 lookups, ignores late callbacks, and leaves explicit IPv6 lookups alone',
  { timeout: 4000 }, async t => {
    const requests = [];
    const results = [];
    const fallback = { address: fallbackIPv4, family: 4 };
    t.mock.method(dns, 'lookup', (target, options, callback) => requests.push({ target, options, callback }));
    function observe(options) {
      return new Promise((resolve, reject) => lookup(hostname, options, (error, value, family) => {
        if (error) return reject(error);
        const result = options.all ? value : { address: value, family };
        results.push(result);
        resolve(result);
      }));
    }

    const allFamilies = observe({ all: true });
    const ipv4Only = observe({ family: 4 });
    const ipv6Only = observe({ family: 'IPv6' });
    assert.equal(requests.length, 3);
    assert.ok(requests.every(({ target, options }) => target === hostname && options.all === true));
    assert.deepEqual(await Promise.all([allFamilies, ipv4Only]), [[fallback], fallback]);

    requests[0].callback(null, [{ address: '203.0.113.25', family: 4 }]);
    requests[1].callback(Object.assign(new Error('still unavailable'), { code: 'EAI_AGAIN' }));
    assert.equal(results.length, 2);
    const ipv6 = { address: '2001:db8::1', family: 6 };
    requests[2].callback(null, [ipv6]);
    assert.deepEqual(await ipv6Only, ipv6);
  });

test('returns non-DNS errors instead of replacing them with the known IPv4', async t => {
  const denied = Object.assign(new Error('lookup permission denied'), { code: 'EPERM' });
  t.mock.method(dns, 'lookup', (_host, _opts, callback) => callback(denied));
  await assert.rejects(resolve({ all: true }), (error) => error === denied);
});
