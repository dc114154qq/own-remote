'use strict';

const { createHash } = require('node:crypto');
const { createWriteStream, promises: fs } = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { inspect, prepareCopies, cleanupUpdate, stagePrefix } = require('./portable-update');
const { promisify } = require('node:util');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const repository = 'dc114154qq/own-remote';
const apiUrl = 'https://api.github.com/repos/' + repository + '/releases/latest';
const assetHosts = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
const versionPattern = /^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/;
const maximumAssetBytes = 512 * 1024 * 1024;
const execute = promisify(execFile);

function releaseOffer(metadata, currentVersion) {
  const tag = typeof metadata?.tag_name === 'string' ? metadata.tag_name : '';
  const version = tag.slice(1);
  if (!tag.startsWith('v') || !versionPattern.test(version) || !versionPattern.test(currentVersion) ||
      metadata.draft !== false || metadata.prerelease !== false) throw Error('更新信息格式无效。');
  const current = currentVersion.split('.').map(Number);
  const latest = version.split('.').map(Number);
  const changed = latest.findIndex((part, index) => part !== current[index]);
  if (changed < 0 || latest[changed] < current[changed]) return null;

  const name = 'Own-Remote-' + version + '-win-x64.zip';
  const releasePath = '/' + repository + '/releases/download/' + tag + '/' + name;
  const url = 'https://github.com' + releasePath;
  const asset = Array.isArray(metadata.assets) && metadata.assets.find((item) => item?.name === name);
  if (asset?.state !== 'uploaded' || asset.browser_download_url !== url ||
      !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > maximumAssetBytes ||
      typeof asset.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/i.test(asset.digest)) {
    throw Error('新版本没有可校验的 Windows 安装包。');
  }
  return { version, name, url, size: asset.size, sha256: asset.digest.slice(7).toLowerCase() };
}

async function checkRelease(currentVersion, request = fetch) {
  const response = await request(apiUrl, {
    headers: { Accept: 'application/vnd.github+json' },
    redirect: 'error', signal: AbortSignal.timeout(12000)
  });
  try {
    if (!response.ok || !response.body) throw Error('GitHub 更新服务暂时不可用。');
    let count = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      count += chunk.byteLength;
      if (count > 2 * 1024 * 1024) throw Error('更新信息超过大小限制。');
      chunks.push(Buffer.from(chunk));
    }
    return releaseOffer(JSON.parse(Buffer.concat(chunks).toString('utf8')), currentVersion);
  } finally {
    if (!response.bodyUsed) await response.body?.cancel();
  }
}

async function downloadRelease(offer, filename, request = fetch) {
  const signal = AbortSignal.timeout(10 * 60 * 1000);
  let url = new URL(offer.url);
  for (let hop = 0; hop <= 4; hop++) {
    if (url.protocol !== 'https:' || url.port || url.username || url.password || !assetHosts.has(url.hostname)) {
      throw Error('更新包的下载地址无效。');
    }
    const response = await request(url, { redirect: 'manual', signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const next = response.headers.get('location');
      await response.body?.cancel();
      if (!next) break;
      url = new URL(next, url);
      continue;
    }
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      break;
    }
    let received = 0;
    const hash = createHash('sha256');
    const verify = new Transform({
      transform(chunk, _encoding, callback) {
        received += chunk.length;
        if (received > offer.size) return callback(Error('更新包大小与发行信息不一致。'));
        hash.update(chunk);
        callback(null, chunk);
      }
    });
    await pipeline(Readable.fromWeb(response.body), verify, createWriteStream(filename, { flags: 'wx' }), { signal });
    if (received !== offer.size || hash.digest('hex') !== offer.sha256) throw Error('更新包 SHA-256 校验失败。');
    return;
  }
  throw Error('无法下载 Windows 更新包。');
}

async function stagePortableRelease(parent, offer) {
  await fs.mkdir(parent, { recursive: true });
  const staging = await fs.mkdtemp(path.join(parent, stagePrefix));
  const zip = path.join(staging, offer.name);
  try {
    await downloadRelease(offer, zip);
    const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    const options = { windowsHide: true, timeout: 90000, maxBuffer: 1024 * 1024 };
    const { stdout } = await execute(tar, ['-tf', zip], options);
    const { stdout: files } = await execute(tar, ['-tvf', zip], options);
    if (files.trimEnd().split(/\r?\n/).some((entry) => !/^[-d]/.test(entry))) {
      throw Error('更新包包含不支持的文件类型。');
    }
    const directory = offer.name.slice(0, -4);
    for (const entry of stdout.trimEnd().split(/\r?\n/)) {
      const parts = entry.replace(/\/$/, '').split('/');
      if (parts[0] !== directory || parts.some((part) => !part || part === '.' || part === '..' || /[:\\\x00-\x1f]|[. ]$/.test(part))) {
        throw Error('更新包包含无效路径。');
      }
    }
    await execute(tar, ['-xf', zip, '-C', staging], options);
    const executable = path.join(staging, directory, 'Own Remote.exe');
    if (!(await fs.lstat(executable)).isFile()) throw Error('更新包缺少新版程序。');
    await fs.unlink(zip);
    return executable;
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function installPortableRelease(root, offer, beforeQuit) {
  const executable = await stagePortableRelease(root, offer);
  const incoming = path.dirname(executable);
  const staging = path.dirname(incoming);
  let worker;
  try {
    const { previous } = await inspect(root, incoming, offer.version);
    await prepareCopies(incoming);
    // The downloaded runtime keeps the current program and all its DLLs unlocked.
    worker = spawn(executable, [path.join(__dirname, 'portable-update.js'), offer.version,
      previous, String(process.pid)], {
      cwd: staging, detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    });
    await new Promise((resolve, reject) => {
      const failed = () => {
        clearTimeout(timer);
        reject(Error('更新助手启动失败，请检查安装目录权限。'));
      };
      const timer = setTimeout(failed, 15000);
      worker.once('error', failed);
      worker.once('exit', failed);
      worker.stdout.setEncoding('utf8');
      let message = '';
      worker.stdout.on('data', chunk => {
        message += chunk;
        if (message.includes('ready\n')) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    beforeQuit();
    worker.stdout.destroy();
    worker.unref();
  } catch (error) {
    worker?.kill();
    await fs.rm(staging, { recursive: true, force: true, maxRetries: 6, retryDelay: 250 }).catch(() => {});
    throw error;
  }
}

module.exports = { checkRelease, releaseOffer, downloadRelease, installPortableRelease, cleanupUpdate };
