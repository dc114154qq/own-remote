'use strict';

const { spawn } = require('node:child_process');

// Hold only the local offer. The capture worker waits for a verified answer before StartCapture.
function prepareHdrMedia(binary, configuration) {
  let consumer;
  let pendingOffer;
  let expired = false;
  const worker = startHdrMedia({
    binary, configuration, answerTimeout: 21000,
    offer(sdp) {
      if (consumer) consumer.offer(sdp);
      else pendingOffer = sdp;
    },
    connected() { consumer?.connected?.(); },
    suspended() { consumer?.suspended(); },
    ended() { expired = true; consumer?.ended(); }
  });
  const timer = setTimeout(stop, 9000);
  timer.unref();
  function stop() {
    clearTimeout(timer);
    if (!consumer && !expired) worker.stop();
    expired = true;
  }
  return {
    stop,
    take(options) {
      if (expired || consumer || !['x', 'y', 'fps', 'height', 'bitrate', 'relay', 'avc', 'adaptive', 'autoSize'].every(
        key => configuration[key] === options.configuration[key])) {
        stop();
        return null;
      }
      clearTimeout(timer);
      consumer = options;
      if (pendingOffer) consumer.offer(pendingOffer);
      return worker;
    }
  };
}

function startHdrMedia({ binary, configuration, offer, connected: onConnected, suspended, ended, answerTimeout = 12000 }) {
  const child = spawn(binary, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  let closed = false;
  let offered = false;
  let answered = false;
  let connected = false;
  let sourceIndex = 0;
  let partial = '';
  let deadline = setTimeout(fail, 6500);
  deadline.unref();

  function stop() {
    if (closed) return;
    closed = true;
    clearTimeout(deadline);
    child.stdin.end();
    const kill = setTimeout(() => child.kill(), 750);
    kill.unref();
    child.once('exit', () => clearTimeout(kill));
  }

  function fail() {
    if (closed) return;
    stop();
    ended();
  }

  function send(type, bytes) {
    if (closed || !child.stdin.writable) return false;
    const record = Buffer.allocUnsafe(5 + bytes.length);
    record.writeUInt8(type);
    record.writeUInt32BE(bytes.length, 1);
    bytes.copy(record, 5);
    child.stdin.write(record);
    return true;
  }

  function answer(sdp) {
    if (!offered || answered || typeof sdp !== 'string' || sdp.length === 0 || sdp.length > 96 * 1024) return false;
    answered = send(2, Buffer.from(sdp));
    return answered;
  }

  function receive(line) {
    let event;
    try { event = JSON.parse(line); } catch { return fail(); }
    if (event?.type === 'offer' && !offered && typeof event.sdp === 'string' && event.sdp.length <= 96 * 1024) {
      offered = true;
      clearTimeout(deadline);
      deadline = setTimeout(fail, answerTimeout);
      deadline.unref();
      offer(event.sdp);
    } else if (event?.type === 'connected' && answered && !connected) {
      connected = true;
      clearTimeout(deadline);
      onConnected?.();
    } else if (event?.type === 'sdr' && connected) {
      if ((event.source ?? 0) === sourceIndex) {
        suspended();
      }
    } else {
      fail();
    }
  }

  child.stdout.setEncoding('utf8').on('data', (text) => {
    if (closed) return;
    const lines = (partial + text).split('\n');
    partial = lines.pop();
    if (partial.length > 200000) return fail();
    for (const line of lines) {
      if (closed) break;
      if (line.length > 200000) return fail();
      receive(line);
    }
  });
  child.on('error', fail);
  child.on('exit', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  child.stdout.on('end', fail);
  send(1, Buffer.from(JSON.stringify(configuration)));
  function prepareSource(source) {
    if (connected && !closed) send(3, Buffer.from(JSON.stringify({ ...source, prepare: true })));
  }

  function switchSource(source) {
    if (!connected || !send(3, Buffer.from(JSON.stringify(source)))) return false;
    sourceIndex++;
    return true;
  }

  return { answer, prepareSource, switchSource, stop };
}

module.exports = { startHdrMedia, prepareHdrMedia };
