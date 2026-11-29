'use strict';

const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const { canonicalPeer } = require('./device-shortcut');

const commands = new Set(['echo', 'status', 'device-list', 'device-status', 'device-connect', 'device-disconnect']);

function cliResult(code, message, data) {
  return { success: code === 0, code, message, data };
}

function readCliRequest(line) {
  if (Buffer.byteLength(line) > 8192) return null;
  let request;
  try { request = JSON.parse(line); } catch { return null; }
  if (!request || !commands.has(request.command) ||
      Object.keys(request).some((key) => key !== 'command' && key !== 'deviceId')) return null;
  const { command, deviceId } = request;
  if (command === 'device-connect') return canonicalPeer(deviceId) ? request : null;
  if (command === 'device-disconnect') return deviceId === undefined || canonicalPeer(deviceId) ? request : null;
  return deviceId === undefined ? request : null;
}

function startCliBridge(executable, dispatch) {
  let child;
  let timer;
  let retry;
  let stopped = false;

  function launch() {
    if (stopped) return;
    const process = spawn(executable, ['--bridge'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    child = process;
    const lines = createInterface({ input: process.stdout, crlfDelay: Infinity });
    let started = false;
    timer = setTimeout(() => process.kill(), 6000);
    timer.unref();
    lines.on('line', async (line) => {
      if (stopped || process !== child || process.stdin.destroyed) return;
      if (!started) {
        if (line !== 'ready') { process.kill(); return; }
        started = true;
        clearTimeout(timer);
        return;
      }
      const request = readCliRequest(line);
      let response;
      try { response = request ? await dispatch(request) : cliResult(2, '命令或参数无效。'); }
      catch { response = cliResult(7, '客户端暂时无法处理请求。'); }
      if (stopped || process !== child || process.stdin.destroyed) return;
      const encoded = JSON.stringify(response);
      process.stdin.write((Buffer.byteLength(encoded) <= 1024 * 1024 ? encoded :
        JSON.stringify(cliResult(7, '设备列表超过命令行输出上限。'))) + '\n');
    });
    process.stdout.on('error', () => {});
    process.stdin.on('error', () => {});
    process.on('error', () => {});
    process.once('close', () => {
      lines.close();
      clearTimeout(timer);
      if (child === process) child = undefined;
      if (!stopped) {
        retry = setTimeout(launch, 3000);
        retry.unref();
      }
    });
  }

  launch();
  return () => {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(retry);
    child?.stdin.end();
  };
}

module.exports = { cliResult, readCliRequest, startCliBridge };
