'use strict';

const dgram = require('node:dgram');
const os = require('node:os');
const { execFile } = require('node:child_process');

const MAC_PATTERN = /^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i;

function normalizeMac(mac) {
  if (typeof mac !== 'string') return null;
  const trimmed = mac.trim();
  if (!MAC_PATTERN.test(trimmed)) return null;
  const normalized = trimmed.replace(/-/g, ':').toUpperCase();
  if (normalized === '00:00:00:00:00:00' || normalized === 'FF:FF:FF:FF:FF:FF') return null;
  return normalized;
}

function buildMagicPacket(mac) {
  const normalized = normalizeMac(mac);
  if (!normalized) throw Error('MAC 地址格式无效。');
  const bytes = Buffer.from(normalized.split(':').map((hex) => parseInt(hex, 16)));
  const packet = Buffer.alloc(6 + 16 * 6);
  packet.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i++) {
    bytes.copy(packet, 6 + i * 6);
  }
  return packet;
}

function subnetBroadcast(address, netmask) {
  const ip = address.split('.').map(Number);
  const mask = netmask.split('.').map(Number);
  if (ip.length !== 4 || mask.length !== 4) return null;
  return ip.map((octet, idx) => (octet | (~mask[idx] & 0xff))).join('.');
}

function getHostMacs() {
  const interfaces = os.networkInterfaces();
  const seen = new Set();
  const results = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    if (/mihomo|clash|wintun|zerotier|wsl|hyper-v|vethernet|loopback|tailscale|wireguard/i.test(name)) continue;
    for (const entry of entries || []) {
      if (entry.internal || entry.family !== 'IPv4') continue;
      if (/^198\.(18|19)\./.test(entry.address) || /^169\.254\./.test(entry.address)) continue;
      const mac = normalizeMac(entry.mac);
      if (mac && !seen.has(mac)) {
        seen.add(mac);
        results.push({ name, mac, address: entry.address, broadcast: subnetBroadcast(entry.address, entry.netmask) });
      }
    }
  }
  return results;
}

function sendMagicPacket(mac, port = 9) {
  const packet = buildMagicPacket(mac);
  const targets = new Set(['255.255.255.255']);
  for (const item of getHostMacs()) {
    if (item.broadcast) targets.add(item.broadcast);
  }
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.once('error', (err) => {
      try { socket.close(); } catch {}
      reject(err);
    });
    socket.bind(0, () => {
      try { socket.setBroadcast(true); } catch {}
      let remaining = targets.size;
      let sent = 0;
      for (const addr of targets) {
        socket.send(packet, 0, packet.length, port, addr, (err) => {
          if (!err) sent++;
          if (--remaining === 0) {
            try { socket.close(); } catch {}
            if (sent > 0) resolve(sent);
            else reject(Error('无法发送局域网唤醒包。'));
          }
        });
      }
    });
  });
}

function diagnoseWol() {
  const macs = getHostMacs();
  if (process.env.UU_QA_DIR) {
    return Promise.resolve({
      macs,
      fastStartupEnabled: false,
      adapters: macs.map((m) => ({ name: m.name, mac: m.mac, wakeOnMagicPacket: true }))
    });
  }
  const script = [
    '$ErrorActionPreference = "SilentlyContinue"',
    '$fast = (Get-ItemProperty -Path "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Power" -Name HiberbootEnabled).HiberbootEnabled',
    '$adapters = @(Get-NetAdapter -Physical | Where-Object { $_.Status -eq "Up" } | ForEach-Object {',
    '  $pm = Get-NetAdapterPowerManagement -Name $_.Name',
    '  [PSCustomObject]@{ name = $_.Name; mac = $_.MacAddress; status = $_.Status; wakeOnMagicPacket = ($pm.WakeOnMagicPacket -eq "Enabled") }',
    '})',
    '[PSCustomObject]@{ fastStartupEnabled = ($fast -eq 1); adapters = $adapters } | ConvertTo-Json -Depth 4 -Compress'
  ].join('; ');
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 6000 }, (error, stdout) => {
      if (error || !stdout) {
        return resolve({ macs, fastStartupEnabled: null, adapters: [] });
      }
      try {
        const parsed = JSON.parse(stdout.trim());
        const adapters = Array.isArray(parsed.adapters) ? parsed.adapters : parsed.adapters ? [parsed.adapters] : [];
        resolve({ macs, fastStartupEnabled: parsed.fastStartupEnabled === true, adapters });
      } catch {
        resolve({ macs, fastStartupEnabled: null, adapters: [] });
      }
    });
  });
}

module.exports = { normalizeMac, buildMagicPacket, getHostMacs, sendMagicPacket, diagnoseWol };
