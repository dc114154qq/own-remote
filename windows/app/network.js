'use strict';

const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const { isIPv4 } = require('node:net');

const SIGNAL_DNS_FAILURES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT']);
const SIGNAL_DNS_BUDGET_MS = 1000;

function isFakeIP(address) {
  return /^(?:0*:0*:0*:0*:0*:ffff:|::ffff:)?198\.(?:18|19)\./i.test(address || '');
}

function signalingLookup(expectedHost, fallbackIPv4, hostname, options, callback) {
  if (hostname !== expectedHost) return dns.lookup(hostname, options, callback);
  const allowIpv4Fallback = options.family !== 6 && options.family !== 'IPv6';
  let completed = false;
  let deadline;
  function finish(error, addresses) {
    if (completed) return;
    completed = true;
    clearTimeout(deadline);
    if (error && !SIGNAL_DNS_FAILURES.has(error.code)) return callback(error);
    const endpoints = (addresses || []).filter(({ address }) => !isFakeIP(address));
    if (!endpoints.length) {
      if (!allowIpv4Fallback) {
        return callback(error || Object.assign(new Error('No IPv6 address for signaling'), { code: 'ENOTFOUND' }));
      }
      endpoints.push({ address: fallbackIPv4, family: 4 });
    }
    if (options.all) callback(null, endpoints);
    else callback(null, endpoints[0].address, endpoints[0].family);
  }
  dns.lookup(hostname, { ...options, all: true }, finish);
  // Leave time for TLS and the WebSocket upgrade when Windows DNS stalls.
  if (!completed && allowIpv4Fallback) deadline = setTimeout(finish, SIGNAL_DNS_BUDGET_MS);
}

function requestOptions(origin, environment = process.env) {
  const ipv4 = environment.OWN_REMOTE_SIGNAL_IPV4;
  if (!origin || origin !== environment.OWN_REMOTE_SIGNAL_ORIGIN || !isIPv4(ipv4 || '')) return {};
  const endpoint = new URL(origin);
  if (endpoint.protocol !== 'https:') return {};
  return { lookup: signalingLookup.bind(null, endpoint.hostname, ipv4) };
}

function stunServers(origin) {
  if (!origin) return [];
  return ['stun:' + new URL(origin).hostname + ':3478'];
}

function signalHttp(origin, endpoint, payload, agent) {
  const url = new URL(endpoint, origin);
  const request = url.protocol === 'https:' ? https.request : http.request;
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = request(url, {
      ...(agent ? { agent } : requestOptions(origin)),
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? undefined : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      signal: AbortSignal.timeout(8000)
    }, (res) => {
      res.once('error', reject);
      res.once('end', () => resolve(res.statusCode));
      res.resume();
    });
    req.once('error', reject);
    req.end(body);
  });
}

function postEnrollment(origin, payload, agent) { return signalHttp(origin, '/v1/enroll', payload, agent); }
function checkSignalHealth(origin, agent) { return signalHttp(origin, '/healthz', undefined, agent); }

module.exports = { requestOptions, stunServers, postEnrollment, checkSignalHealth };
