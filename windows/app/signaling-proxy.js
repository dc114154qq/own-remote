'use strict';

const { isIP } = require('node:net');
const { domainToASCII } = require('node:url');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');

function proxyHost(value) {
  if (typeof value !== 'string' || value.length > 255 || !value || value.trim() !== value) return null;
  const ip = value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1) : value;
  if (ip.includes('%')) return null;
  if (isIP(ip)) return ip.toLowerCase();
  if (value.match(/[\s@/?#:\\%\[\]]/u)) return null;
  const host = domainToASCII(value).toLowerCase();
  if (host.length > 253 || !host.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) return null;
  // Reject noncanonical spellings (e.g. octal and short IPv4 forms) normalized by URL parsers.
  if (isIP(host) && host !== value) return null;
  return host;
}

function validCredentials(username, password) {
  return typeof username === 'string' && typeof password === 'string' && !/[\p{Cc}:]/u.test(username) &&
    !/\p{Cc}/u.test(password) && Buffer.byteLength(username) <= 255 && Buffer.byteLength(password) <= 255 &&
    (!password || Boolean(username));
}

function readProxy(value = { mode: 'direct' }, previous) {
  const mode = value?.mode;
  if (mode === 'direct' || mode === 'system') return { mode };
  if (mode !== 'manual' || !['http', 'socks5'].includes(value.protocol)) return null;
  const host = proxyHost(value.host);
  const { protocol, port, username } = value;
  const matches = previous?.mode === 'manual' && previous.protocol === protocol && previous.host === host &&
    previous.port === port && previous.username === username;
  const password = value.keepPassword === true && matches ? previous.password : value.password;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || !validCredentials(username, password)) return null;
  return { mode, protocol, host, port, username, password };
}

function publicProxy(value) {
  if (value.mode !== 'manual') return { mode: value.mode };
  const { password, ...settings } = value;
  return { ...settings, hasPassword: Boolean(password) };
}

function systemProxyRoute(result) {
  for (const candidate of result.split(';')) {
    const route = candidate.trim();
    if (route === 'DIRECT') return null;
    const parts = /^(PROXY|HTTP|HTTPS|SOCKS|SOCKS4|SOCKS5) ([^\s]+):(\d{1,5})$/.exec(route);
    if (!parts) continue;
    const host = proxyHost(parts[2]);
    const port = Number(parts[3]);
    if (!host || port < 1 || port > 65535) continue;
    const schemes = { PROXY: 'http', HTTP: 'http', HTTPS: 'https', SOCKS: 'socks4a', SOCKS4: 'socks4a', SOCKS5: 'socks5h' };
    return { protocol: schemes[parts[1]], host, port };
  }
  throw Error('系统代理没有可用路由。');
}

async function resolveSignalProxy(preference, destination, resolveSystem) {
  const resolved = preference.mode === 'system' ? systemProxyRoute(await resolveSystem(destination)) :
    preference.mode === 'manual' ? preference : null;
  if (!resolved) return { agent: undefined, route: 'direct' };
  const { protocol, host, port, username, password } = resolved;
  const scheme = protocol === 'socks5' ? 'socks5h' : protocol;
  const url = new URL(`${scheme}://${isIP(host) === 6 ? '[' + host + ']' : host}:${port}`);
  if (username) url.username = encodeURIComponent(username);
  if (password) url.password = encodeURIComponent(password);
  const agent = scheme.startsWith('socks') ? new SocksProxyAgent(url, { timeout: 6000 }) : new HttpsProxyAgent(url);
  return { agent, route: scheme.startsWith('socks') ? 'SOCKS' : 'HTTP' };
}

module.exports = { readProxy, publicProxy, resolveSignalProxy, systemProxyRoute };
