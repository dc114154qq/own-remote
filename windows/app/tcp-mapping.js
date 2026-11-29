'use strict';

const { randomBytes } = require('node:crypto');
const { createServer, createConnection } = require('node:net');

const loopback = '127.0.0.1';
const idPattern = /^[a-f0-9]{32}$/;
const mappingLimit = 8;
const streamLimit = 12;
const chunkBytes = 12 * 1024;
const initialCredit = 4;
const wireLimit = 17 * 1024;
const refillRate = 768 * 1024;
const idleMs = 120_000;
const tcpPort = (value) => Number.isSafeInteger(value) && value > 0 && value <= 65535;
const tcpMappingId = (value) => typeof value === 'string' && idPattern.test(value);
const token = () => randomBytes(16).toString('hex');

function normalizeTargetHost(value) {
  if (value === undefined || value === null || value === '') return loopback;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return loopback;
  if (trimmed === loopback) return loopback;
  const match = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(trimmed);
  if (!match) return null;
  const [a, b, c, d] = match.slice(1).map(Number);
  if (a > 255 || b > 255 || c > 255 || d > 255) return null;
  // Strictly allow RFC 1918 private IPv4 LAN addresses only (no public IPs, link-local, or DNS hostnames).
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
    if (d === 0 || d === 255) return null;
    return `${a}.${b}.${c}.${d}`;
  }
  return null;
}

function mappingName(value) {
  return typeof value === 'string' && value.length <= 64 && !/[\p{Cc}\p{Cf}]/u.test(value) ? value.trim() : '';
}

function readTcpMappings(value, publicOnly = false) {
  if (!Array.isArray(value) || value.length > mappingLimit) return [];
  const entries = [];
  for (const entry of value) {
    const name = mappingName(entry?.name);
    const host = publicOnly ? loopback : normalizeTargetHost(entry?.host);
    if (!name || !tcpMappingId(entry.id) || (!publicOnly && (!host || !tcpPort(entry.port))) ||
        entries.some((item) => item.id === entry.id || (!publicOnly && item.host === host && item.port === entry.port))) return [];
    entries.push(publicOnly ? { id: entry.id, name } : { id: entry.id, name, host, port: entry.port });
  }
  return entries;
}

function createTcpMapping(value, entries) {
  const name = mappingName(value?.name);
  const host = normalizeTargetHost(value?.host);
  if (!name || !host || !tcpPort(value.port) || entries.length >= mappingLimit ||
      entries.some((item) => (item.host || loopback) === host && item.port === value.port)) return null;
  return { id: token(), name, host, port: value.port };
}

function readPacket(text) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > wireLimit) return null;
  let frame;
  try { frame = JSON.parse(text); } catch { return null; }
  if (!frame || typeof frame.type !== 'string' || frame.v !== 1) return null;
  if (frame.type === 'hello' && Object.keys(frame).length === 2) return frame;
  if (!tcpMappingId(frame.epoch)) return null;
  if (frame.type === 'catalog') return frame;
  if (!tcpMappingId(frame.stream)) return null;
  return frame;
}

function createTcpMapSession({ role, allowed, mappings, send, changed, failed }) {
  const streams = new Map();
  const listeners = new Map();
  const requests = new Set();
  let startedAt = performance.now();
  let budget = 16;
  let receiveAt = startedAt;
  let sendAt = startedAt;
  let sendBudget = refillRate;
  let receiveBudget = 2 * 1024 ** 2;
  let epoch = role === 'host' ? token() : null;
  let remote = [];
  let closed = false;
  let lastHello = -Infinity;
  let pumpTimer;

  const isLive = () => !closed && allowed();
  const emit = (type, fields = {}) => {
    if (!isLive() || !epoch) return false;
    send(JSON.stringify({ type, v: 1, epoch, ...fields }));
    return true;
  };

  function state() {
    return {
      entries: remote,
      listeners: [...listeners.values()].filter((entry) => entry.port).map(({ id, port }) => ({ id, port })),
      active: streams.size
    };
  }

  function refresh() {
    if (!isLive() || role !== 'controller' || epoch) return;
    const now = performance.now();
    if (now - lastHello < 1500) return;
    lastHello = now;
    send(JSON.stringify({ v: 1, type: 'hello' }));
  }

  function withinOpenBudget() {
    const now = performance.now();
    budget = Math.min(16, budget + (now - startedAt) / 250);
    startedAt = now;
    if (budget < 1) return false;
    budget--;
    return true;
  }

  function withinReceiveBudget(length) {
    const now = performance.now();
    receiveBudget = Math.min(2 * 1024 ** 2, receiveBudget + (now - receiveAt) * (1024 ** 2 / 1000));
    receiveAt = now;
    if (receiveBudget < length) return false;
    receiveBudget -= length;
    return true;
  }

  function terminate(stream, notify = false) {
    if (streams.get(stream.id) !== stream) return;
    streams.delete(stream.id);
    clearTimeout(stream.openTimer);
    stream.socket.destroy();
    if (notify) emit('close', { stream: stream.id });
    changed();
  }

  function stopListener(id) {
    const record = listeners.get(id);
    if (!record) return;
    listeners.delete(id);
    record.server.close();
    record.resolve?.(null);
    for (const stream of streams.values()) if (stream.mapping === id) terminate(stream, true);
    changed();
  }

  function reset() {
    for (const stream of streams.values()) terminate(stream);
    for (const id of listeners.keys()) stopListener(id);
    requests.clear();
  }

  function close(fail = false) {
    if (closed) return;
    closed = true;
    clearTimeout(pumpTimer);
    reset();
    remote = [];
    epoch = null;
    changed();
    if (fail) failed();
  }

  function announceCatalog() {
    if (role === 'host') emit('catalog', { entries: mappings().map(({ id, name }) => ({ id, name })) });
  }

  function finishSend(stream) {
    if (stream.localEnd && !stream.endSent && stream.ready) {
      stream.endSent = true;
      if (!emit('end', { stream: stream.id })) terminate(stream);
    }
  }

  function pump(stream) {
    if (streams.get(stream.id) !== stream || !stream.ready) return;
    if (!isLive()) return terminate(stream);
    while (stream.sendCredit > 0) {
      const buffered = stream.socket.readableLength;
      if (!buffered) break;
      const count = Math.min(chunkBytes, buffered);
      const now = performance.now();
      sendBudget = Math.min(refillRate, sendBudget + (now - sendAt) * refillRate / 1000);
      sendAt = now;
      if (sendBudget < count) {
        if (!pumpTimer) pumpTimer = setTimeout(() => {
          pumpTimer = undefined;
          for (const pending of streams.values()) pump(pending);
        }, 30);
        break;
      }
      const bytes = stream.socket.read(count);
      if (!bytes) break;
      sendBudget -= bytes.length;
      stream.sendCredit--;
      if (!emit('data', { stream: stream.id, bytes: bytes.toString('base64') })) return terminate(stream);
    }
    finishSend(stream);
  }

  function ownStream(socket, id, mapping) {
    const stream = { id, socket, mapping, ready: false, sendCredit: initialCredit, receiveCredit: initialCredit };
    streams.set(id, stream);
    stream.openTimer = setTimeout(() => terminate(stream, true), 8000);
    socket.setTimeout(idleMs, () => terminate(stream, true));
    socket.on('error', () => terminate(stream, true));
    socket.on('close', () => terminate(stream, !stream.localEnd || !stream.remoteEnd));
    socket.on('readable', () => pump(stream));
    socket.on('end', () => {
      stream.localEnd = true;
      finishSend(stream);
    });
    changed();
    return stream;
  }

  function readyStream(stream) {
    if (!isLive() || streams.get(stream.id) !== stream) return terminate(stream);
    clearTimeout(stream.openTimer);
    stream.ready = true;
    pump(stream);
  }

  function activate(frame) {
    if (role !== 'host' || !tcpMappingId(frame.mapping) || requests.has(frame.stream)) return;
    if (requests.size >= 1024) return close(true);
    const mapping = mappings().find(({ id }) => id === frame.mapping);
    if (!mapping || streams.size >= streamLimit || !withinOpenBudget()) {
      emit('close', { stream: frame.stream });
      return;
    }
    requests.add(frame.stream);
    const targetHost = normalizeTargetHost(mapping.host) || loopback;
    const socket = createConnection({ host: targetHost, port: mapping.port, allowHalfOpen: true, highWaterMark: chunkBytes });
    const stream = ownStream(socket, frame.stream, mapping.id);
    socket.once('connect', () => {
      if (!isLive() || streams.get(frame.stream) !== stream) return terminate(stream);
      if (!emit('opened', { stream: stream.id })) return terminate(stream);
      readyStream(stream);
    });
  }

  function receiveData(frame, stream) {
    if (!stream.ready || stream.remoteEnd || stream.receiveCredit <= 0 || typeof frame.bytes !== 'string' ||
        !frame.bytes.length || frame.bytes.length > Math.ceil(chunkBytes / 3) * 4) return close(true);
    const bytes = Buffer.from(frame.bytes, 'base64');
    if (!bytes.length || bytes.length > chunkBytes || bytes.toString('base64') !== frame.bytes || !withinReceiveBudget(bytes.length))
      return close(true);
    stream.receiveCredit--;
    stream.socket.write(bytes, (error) => {
      if (streams.get(stream.id) !== stream) return;
      if (error || !isLive()) return terminate(stream, true);
      stream.receiveCredit++;
      emit('credit', { stream: stream.id });
    });
  }

  function receive(text) {
    if (!isLive()) return false;
    const frame = readPacket(text);
    if (!frame) { close(true); return false; }
    if (frame.type === 'hello') {
      const now = performance.now();
      if (role === 'host' && now - lastHello >= 900) {
        lastHello = now;
        announceCatalog();
      }
      return true;
    }
    if (frame.type === 'catalog' && role === 'controller') {
      const catalog = readTcpMappings(frame.entries, true);
      if (!Array.isArray(frame.entries) || catalog.length !== frame.entries.length) { close(true); return false; }
      if (epoch !== frame.epoch) reset();
      epoch = frame.epoch;
      remote = catalog;
      for (const id of listeners.keys()) if (!remote.some((entry) => entry.id === id)) stopListener(id);
      changed();
      return true;
    }
    if (frame.epoch !== epoch) return false;
    if (frame.type === 'open') { activate(frame); return true; }
    const stream = streams.get(frame.stream);
    if (!stream) return true;
    switch (frame.type) {
      case 'opened':
        if (role !== 'controller' || stream.ready) close(true);
        else readyStream(stream);
        break;
      case 'data': receiveData(frame, stream); break;
      case 'credit':
        if (!stream.ready || stream.sendCredit >= initialCredit) close(true);
        else { stream.sendCredit++; pump(stream); }
        break;
      case 'end':
        if (!stream.ready || stream.remoteEnd) close(true);
        else { stream.remoteEnd = true; stream.socket.end(); }
        break;
      case 'close': terminate(stream); break;
      default: close(true); return false;
    }
    return !closed;
  }

  function listen(id, port) {
    if (!isLive() || role !== 'controller' || !tcpMappingId(id) || !(port === 0 || tcpPort(port)) ||
        !remote.some((entry) => entry.id === id) || listeners.has(id) || listeners.size >= mappingLimit) return Promise.resolve(null);
    const record = { id };
    const server = createServer({ allowHalfOpen: true, highWaterMark: chunkBytes }, (socket) => {
      if (!record.port || !isLive() || !socket.remoteAddress || socket.remoteAddress !== loopback ||
          streams.size >= streamLimit || !withinOpenBudget()) {
        socket.destroy();
        return;
      }
      const stream = ownStream(socket, token(), id);
      if (!emit('open', { stream: stream.id, mapping: id })) terminate(stream);
    });
    record.server = server;
    listeners.set(id, record);
    return new Promise((resolve) => {
      record.resolve = resolve;
      server.on('error', () => { if (listeners.get(id) === record) stopListener(id); });
      server.listen({ host: loopback, port, exclusive: true, backlog: 12 }, () => {
        if (listeners.get(id) !== record || !isLive()) {
          server.close();
          if (listeners.get(id) === record) stopListener(id);
          return;
        }
        record.port = server.address().port;
        record.resolve = undefined;
        resolve(record.port);
        changed();
      });
    });
  }

  return { state, close, receive, listen, stopListener, announceCatalog, refresh };
}

module.exports = { createTcpMapSession, createTcpMapping, readTcpMappings, normalizeTargetHost, tcpMappingId, tcpPort, wireLimit };
