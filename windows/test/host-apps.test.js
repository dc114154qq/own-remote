'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const vm = require('node:vm');
const { HOST_APPS_LIMIT, isExecutablePath, appLabel, hostApplications, publicApplications, newHostApplication,
  prepareApplication } = require('../app/host-apps');

test('the catalog admits local executable paths and exposes opaque IDs and safe labels', () => {
  const executable = 'C:\\Program Files\\测试 & Example\\App\u202e.exe';
  for (const candidate of ['app.exe', '\\evil.exe', 'C:evil.exe', '\\\\server\\share\\app.exe', 'C:\\not.exe:stream',
    'C:\\Legacy.\\app.exe', 'C:\\folder\\..\\app.exe', 'C:\\folder\\app.cmd', 'C:\\folder\\app.exe ']) {
    assert.equal(isExecutablePath(candidate), false, candidate);
  }
  assert.equal(isExecutablePath(executable), true);
  assert.equal(appLabel(executable), 'App');
  assert.equal(appLabel('C:\\' + 'a'.repeat(63) + '😊.exe'), 'a'.repeat(63));
  assert.equal(appLabel('C:\\\u202e.exe'), 'Windows 应用');
  assert.deepEqual(hostApplications(undefined), []);
  const first = newHostApplication(executable, 'a'.repeat(64));
  const copy = newHostApplication(executable, 'a'.repeat(64));
  assert.match(first.id, /^[A-Za-z0-9_-]{22}$/);
  assert.notEqual(first.id, copy.id);
  assert.deepEqual(hostApplications([first, { ...first }, { ...copy, filename: 'malicious.cmd' }]), [first]);
  assert.deepEqual(publicApplications([first]), [{ id: first.id, label: 'App' }]);
  assert.equal(hostApplications(Array.from({ length: 17 }, () => newHostApplication(executable, 'a'.repeat(64)))).length,
    HOST_APPS_LIMIT);
});

test('native launch validates a PE image, locks its contents, rejects reparses, and starts an exact fixture without arguments',
  { skip: process.platform !== 'win32' }, async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uu-host-apps-'));
    const junction = path.join(directory, 'junction');
    t.after(async () => {
      // Remove the reparse point before walking its target during recursive cleanup.
      if (fs.existsSync(junction)) fs.rmdirSync(junction);
      // The launched fixture can exit just after writing the marker and still hold its image open.
      await fs.promises.rm(directory, { recursive: true, force: true, maxRetries: 12, retryDelay: 80 });
    });
    const compiler = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
    const helper = path.join(directory, 'AppLaunchTest.exe');
    const appDirectory = path.join(directory, 'apps');
    const fixture = path.join(appDirectory, '测试 & Fixture.exe');
    const fixtureSource = path.join(directory, 'Fixture.cs');
    const marker = path.join(appDirectory, 'launched.txt');
    fs.mkdirSync(appDirectory);
    fs.writeFileSync(fixtureSource, `using System;
      using System.IO;
      internal static class Fixture {
        private static void Main(string[] args) {
          File.WriteAllText("launched.txt", String.Join("|", args));
        }
      }`);
    for (const [target, output, args] of [
      ['exe', helper, ['/define:REMOTE_APP_LAUNCH,REMOTE_INPUT_TEST', path.join(__dirname, '../app/RemoteInput.cs'),
        path.join(__dirname, '../app/RemoteAppLaunch.cs')]],
      ['winexe', fixture, [fixtureSource]]
    ]) {
      const build = spawnSync(compiler, ['/nologo', '/platform:x64', '/target:' + target, '/out:' + output, ...args],
        { encoding: 'utf8', windowsHide: true });
      assert.ifError(build.error);
      assert.equal(build.status, 0, build.stdout + build.stderr);
    }

    const hash = createHash('sha256').update(fs.readFileSync(fixture)).digest('hex');
    assert.deepEqual(await prepareApplication(helper, fixture), { sha256: hash, launched: false });
    assert.deepEqual(await prepareApplication(helper, fixture, () => false), { sha256: hash, launched: false });
    assert.equal(fs.existsSync(marker), false);

    const badImage = path.join(directory, 'fake.exe');
    fs.writeFileSync(badImage, Buffer.alloc(128));
    assert.equal(await prepareApplication(helper, badImage), null);
    fs.symlinkSync(appDirectory, junction, 'junction');
    assert.equal(await prepareApplication(helper, path.join(junction, path.basename(fixture))), null);

    let lockedWrite = false;
    let lockedRename = false;
    const result = await prepareApplication(helper, fixture, (receivedHash) => {
      if (receivedHash !== hash) return false;
      try { fs.closeSync(fs.openSync(fixture, 'r+')); } catch { lockedWrite = true; }
      try { fs.renameSync(fixture, fixture + '.rename'); } catch { lockedRename = true; }
      return lockedWrite && lockedRename;
    });
    assert.ok(lockedWrite, 'the executable handle denied a concurrent write open');
    assert.ok(lockedRename, 'the executable handle denied a concurrent rename');
    assert.deepEqual(result, { sha256: hash, launched: true });
    for (let attempt = 0; attempt < 50 && !fs.existsSync(marker); attempt++) await delay(20);
    assert.equal(fs.readFileSync(marker, 'utf8'), '');

    const aborted = new AbortController();
    aborted.abort();
    assert.equal(await prepareApplication(helper, fixture, () => true, aborted.signal), null);
  });

test('main IPC bounds app launches to signed writable direct sessions and cancels stale pre-launch checks', async (t) => {
  const appPath = path.join(__dirname, '../app');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uu-host-app-gate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const entry = newHostApplication('C:\\fixtures\\Example.exe', 'f'.repeat(64));
  const bindings = new Map();
  const checks = [];
  const events = [];
  let now = 1000;
  const fixture = {
    entry,
    win: { webContents: { mainFrame: {}, send: (_channel, value) => events.push(value) }, isDestroyed: () => false }
  };
  const electron = {
    protocol: { registerSchemesAsPrivileged() {} },
    app: { commandLine: { getSwitchValue: () => '', appendSwitch() {} }, requestSingleInstanceLock: () => true,
      whenReady: () => new Promise(() => {}), on() {}, getPath: () => root },
    ipcMain: { handle: (channel, fn) => bindings.set(channel, fn) },
    safeStorage: { encryptString: (value) => Buffer.from(value) }
  };
  const hostApps = {
    ...require('../app/host-apps'),
    prepareApplication: (_helper, filename, commit, signal) => new Promise((resolve) => {
      checks.push({ filename, signal, finish: (sha256) => resolve({ launched: !signal.aborted && commit(sha256) }) });
    })
  };
  const filename = path.join(appPath, 'main.js');
  const script = new vm.Script(fs.readFileSync(filename, 'utf8') + `
    win = fixture.win;
    ready = allowHosting = true;
    profile = { hostApplications: [fixture.entry], trustedControllers: { peer: { permissions: ['view', 'input'] } } };
    fixture.seed = (permissions) => {
      active = { id: 'session', peer: 'peer', role: 'host', authorized: true, permission: permissions, directRestart: true };
    };
    fixture.openPrompt = () => showProtectedDialog(() => new Promise((resolve) => { fixture.dismiss = resolve; }),
      new AbortController().signal);
    fixture.restart = () => {
      active.appRouteGeneration = 1;
      active.restartPending = true;
      clearSessionAppsRoute(active);
    };
    fixture.answerRestart = () => { active.restartPending = false; };
    fixture.clearDeviceTrust = () => { delete profile.trustedControllers.peer; };
    fixture.url = DISPLAY_URI;
    bindIpc();
  `, { filename });
  script.runInNewContext({
    require(name) {
      if (name === 'electron') return electron;
      if (name === 'ws') return {};
      if (name === './file-transfer') return { FileTransfer: class {} };
      if (name === './host-apps') return hostApps;
      return require(name.startsWith('.') ? path.join(appPath, name) : name);
    },
    fixture, __dirname: appPath, process: { platform: 'win32', env: {} },
    Buffer, AbortController, AbortSignal, performance: { now: () => now }
  });
  const sender = fixture.win.webContents;
  sender.mainFrame.url = fixture.url;
  const request = (name, value) => bindings.get('remote:' + name)({ sender, senderFrame: sender.mainFrame }, value);
  const list = () => request('session-apps', 'session');
  const launch = (appId = entry.id) => request('session-app-launch', { id: 'session', appId });
  const route = (verified, sequence, generation = 0) => request('session-apps-route', { id: 'session', verified, sequence, generation });

  fixture.seed(['view']);
  assert.equal(route(true, 1), false);
  assert.equal(list(), null);
  assert.equal(await launch(), false);
  fixture.seed(['view', 'input']);
  assert.equal(list(), null);
  assert.equal(route(true, 1), true);
  assert.equal(JSON.stringify(list()), JSON.stringify([{ id: entry.id, label: 'Example' }]));
  assert.equal(await launch(newHostApplication(entry.filename, entry.sha256).id), false);

  const prePrompt = launch();
  assert.equal(checks.length, 1);
  assert.equal(await launch(), false);
  const prompt = fixture.openPrompt();
  assert.equal(checks[0].signal.aborted, true);
  assert.equal(list().length, 1);
  assert.equal(await launch(), false);
  checks[0].finish(entry.sha256);
  assert.equal(await prePrompt, false);
  fixture.dismiss(null);
  await prompt;

  now += 1000;
  const preRestart = launch();
  assert.equal(checks.length, 2);
  fixture.restart();
  assert.equal(checks[1].signal.aborted, true);
  assert.equal(route(true, 2), false);
  assert.equal(route(true, 3, 1), false);
  checks[1].finish(entry.sha256);
  assert.equal(await preRestart, false);
  fixture.answerRestart();
  assert.equal(route(true, 4, 1), true);
  assert.equal(route(false, 3, 1), false);

  now += 1000;
  const replaced = launch();
  checks[2].finish('0'.repeat(64));
  assert.equal(await replaced, false);
  now += 1000;
  const permitted = launch();
  checks[3].finish(entry.sha256);
  assert.equal(await permitted, true);

  now += 1000;
  const removed = launch();
  assert.equal(request('host-apps-remove', entry.id).length, 0);
  assert.equal(checks[4].signal.aborted, true);
  checks[4].finish(entry.sha256);
  assert.equal(await removed, false);
  assert.equal(events.at(-1)?.type, 'host-apps-changed');
  assert.equal(list().length, 0);
  fixture.clearDeviceTrust();
  assert.equal(list(), null);
  assert.equal(await launch(), false);
});
