'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');

const program = 'Own Remote.exe';
const stagePrefix = '.own-update-';

async function packageVersion(root) {
  const info = JSON.parse(await fs.readFile(path.join(root, 'resources', 'app', 'package.json'), 'utf8'));
  if (info.name !== 'own-remote-windows' || info.main !== 'app/main.js') throw Error('无法确认便携版目录。');
  for (const relative of [program, 'resources/app/app/main.js']) {
    if (!(await fs.lstat(path.join(root, relative))).isFile()) throw Error('程序文件不完整。');
  }
  return info.version;
}

async function inspect(root, incoming, version) {
  if (await packageVersion(incoming) !== version) throw Error('安装包版本不符。');
  const previous = await packageVersion(root);
  const files = [];
  async function walk(relative) {
    for (const entry of await fs.readdir(path.join(incoming, relative), { withFileTypes: true })) {
      const name = path.join(relative, entry.name);
      const target = await fs.lstat(path.join(root, name)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (entry.isSymbolicLink() || target?.isSymbolicLink() ||
          (target && (entry.isDirectory() !== target.isDirectory() || entry.isFile() !== target.isFile()))) {
        throw Error('安装目录包含冲突的文件或链接。');
      }
      if (entry.isDirectory()) await walk(name);
      else if (entry.isFile()) files.push({ name, existed: Boolean(target) });
      else throw Error('更新包文件类型无效。');
    }
  }
  await walk('');
  return { previous, files };
}

// Prepare before quitting so a full disk or permissions error leaves the app running.
async function prepareCopies(incoming) {
  const next = path.join(path.dirname(incoming), 'next');
  await fs.mkdir(next);
  await fs.cp(incoming, next, { recursive: true, errorOnExist: true, force: false });
}

async function move(source, target) {
  for (let attempt = 0; ; attempt++) {
    try { return await fs.rename(source, target); }
    catch (error) {
      if (attempt >= 40 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      await delay(125);
    }
  }
}

// The staging directory is on the installation volume. Keep all original
// files until the replacement process has started, including the CLI.
async function replacePortable(root, incoming, version, launch, prepared = false) {
  const { files } = await inspect(root, incoming, version);
  const staging = path.dirname(incoming);
  const backup = path.join(staging, 'backup');
  const next = path.join(staging, 'next');
  if (!prepared) await prepareCopies(incoming);
  await fs.mkdir(backup);
  const changed = [];
  const main = files.find(file => file.name === program);
  const rest = files.filter(file => file !== main);
  const save = async file => {
    const original = path.join(root, file.name);
    const saved = path.join(backup, file.name);
    if (file.existed) {
      await fs.mkdir(path.dirname(saved), { recursive: true });
      await move(original, saved);
    } else {
      await fs.mkdir(path.dirname(original), { recursive: true });
    }
    changed.push({ original, saved, file });
  };
  const install = async file => {
    await move(path.join(next, file.name), path.join(root, file.name));
    file.installed = true;
  };
  try {
    // Prevent a shortcut from starting a partially replaced application.
    await save(main);
    for (const file of rest) {
      await save(file);
      await install(file);
    }
    await install(main);
    await launch();
  } catch (error) {
    if (main.installed) {
      await fs.unlink(path.join(root, program));
      main.installed = false;
    }
    for (const { original, saved, file } of changed.reverse()) {
      if (file.installed) await fs.unlink(original);
      if (file.existed) await move(saved, original);
    }
    await fs.rm(backup, { recursive: true, force: true });
    throw error;
  }
}

async function cleanupUpdate(root) {
  const name = process.env.OWN_REMOTE_COMPLETED_UPDATE;
  delete process.env.OWN_REMOTE_COMPLETED_UPDATE;
  if (!/^\.own-update-[a-zA-Z0-9]{6}$/.test(name || '')) return;
  const stage = path.join(root, name);
  if (!(await fs.lstat(stage)).isDirectory()) return;
  if (await fs.readFile(path.join(stage, 'completed'), 'utf8') !== name) return;
  await fs.rm(stage, { recursive: true, force: true, maxRetries: 12, retryDelay: 300 });
}

async function run() {
  const incoming = path.dirname(process.execPath);
  const stage = path.dirname(incoming);
  const root = path.dirname(stage);
  const [version, previous, pid] = process.argv.slice(2);
  if (!path.basename(stage).startsWith(stagePrefix) ||
      path.basename(incoming) !== 'Own-Remote-' + version + '-win-x64' ||
      !/^[1-9]\d*$/.test(pid) || await packageVersion(root) !== previous) throw Error('更新目录无效。');
  process.stdout.write('ready\n');
  for (let count = 0; ; count++) {
    try { process.kill(Number(pid), 0); }
    catch (error) {
      if (error.code === 'ESRCH') break;
      throw error;
    }
    if (count >= 300) throw Error('等待退出超时。');
    await delay(100);
  }
  delete process.env.ELECTRON_RUN_AS_NODE;
  const launch = async failed => {
    const env = { ...process.env, OWN_REMOTE_COMPLETED_UPDATE: path.basename(stage) };
    if (failed) env.OWN_REMOTE_UPDATE_FAILED = '1';
    const child = spawn(path.join(root, program), [], { cwd: root, env, detached: true, stdio: 'ignore' });
    await once(child, 'spawn');
    child.unref();
  };
  // A concurrent updater may have completed while the old process exited.
  if (await packageVersion(root) !== previous) return;
  await fs.writeFile(path.join(stage, 'completed'), path.basename(stage), { flag: 'wx' });
  try {
    await replacePortable(root, incoming, version, () => launch(false), true);
  } catch {
    // A remaining backup means rollback itself failed. Keep it for recovery.
    const backup = await fs.lstat(path.join(stage, 'backup')).catch(() => null);
    if (!backup) await launch(true);
  }
}

if (require.main === module) run().catch(() => { process.exitCode = 1; });

module.exports = { inspect, prepareCopies, replacePortable, cleanupUpdate, stagePrefix };
