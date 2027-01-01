'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../app/main.js'), 'utf8');
const section = (a, b) => source.slice(source.indexOf(a), source.indexOf(b, source.indexOf(a)));
const script = new vm.Script([
  section('function stopInput()', 'async function drainInputForConsent'),
  section('function trackInputDrain(', 'function attachInputHelper('),
  section('function startInputHelper()', 'function watchAdminMouse('),
  section('function writeInputCommands(', 'function input(value)')
].join('\n'));

for (const scenario of ['authorized', 'revoked', 'screen', 'timeout', 'stopped', 'readonly', 'untrusted']) {
  test('mouse helper handoff: ' + scenario, async () => {
    const writes = [];
    let finish;
    let now = 0;
    const active = { id: 'host', screen: 'one', established: true, authorized: true,
      role: 'host', peer: 'peer', permission: ['view', 'input'] };
    const context = vm.createContext({
      active, ready: true, allowHosting: true, hostingPaused: false, windowsSessionLocked: false,
      clientLocked: () => false, canHostInput: () => true, performance: { now: () => now }, Buffer,
      profile: { trustedControllers: { peer: { permissions: ['input'] } } },
      startupAdminMouse: { adminMouse: true, stdin: { writable: true, writableLength: 0, write: data => writes.push(data) } },
      inputHelper: { stdin: { writable: true, end: data => writes.push(data) } },
      inputDrain: undefined, pendingMouseUpgrade: undefined
    });
    script.runInContext(context);
    context.trackInputDrain(new Promise(resolve => { finish = resolve; }));
    const down = context.writeScopedInput(active, active, ['relbutton|0|1']);
    const up = context.writeScopedInput(active, active, ['relbutton|0|0']);
    assert.deepEqual(writes, ['release\n']);
    if (scenario === 'revoked') active.startupAdminMouseRevoked = true;
    if (scenario === 'screen') active.screen = 'two';
    if (scenario === 'timeout') now = 200;
    if (scenario === 'stopped') context.stopInput();
    if (scenario === 'readonly') active.viewOnlyOverride = true;
    if (scenario === 'untrusted') context.profile.trustedControllers = {};
    finish(true);
    const allowed = scenario === 'authorized';
    assert.deepEqual(await Promise.all([down, up]), [allowed, allowed]);
    assert.deepEqual(writes, allowed ? ['release\n', 'relbutton|0|1\nrelbutton|0|0\n'] : ['release\n']);
  });
}
