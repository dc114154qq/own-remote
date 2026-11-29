'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { makeRemoteApps, readRemoteApps } = require('../app/remote-app-channel');

const app = { id: 'A'.repeat(22), label: '测试程序' };
const launchType = 'remote-app-launch';
const resultType = 'remote-app-result';

test('remote app catalogs reject malformed entries, duplicates, and oversize metadata', () => {
  assert.deepEqual(readRemoteApps([{ ...app, filename: 'C:/private.exe' }]), [app]);
  for (const rows of [[{ ...app, id: 'A'.repeat(21) + 'B' }], [{ ...app, label: 'app\u202e' }],
    [{ ...app, label: 'a'.repeat(65) }], [{ ...app, label: ' ' }], [app, app], Array(17).fill(app)]) {
    assert.equal(readRemoteApps(rows), null);
  }
});

test('controller correlates an exact result and invalidates a pending request on a new generation', async (t) => {
  let generation = 0;
  let route = true;
  const sent = [];
  const statuses = [];
  const controller = makeRemoteApps({
    role: 'controller', route: () => route, generation: () => generation, canLaunch: () => route,
    send: (packet) => sent.push(packet), changed() {}, status: (message) => statuses.push(message)
  });
  t.after(() => controller.close());
  controller.refresh();
  await controller.receive({ type: 'remote-apps', version: 1, apps: [app] }, 120);
  assert.deepEqual(controller.list(), [app]);
  assert.equal(controller.launch(app.id), true);
  const first = sent.at(-1);
  assert.equal(first.type, launchType);
  await controller.receive({ ...first, type: resultType, request: 'B'.repeat(21) + 'A', ok: true }, 120);
  assert.equal(controller.busy(), true);
  await controller.receive({ ...first, type: resultType, ok: true }, 120);
  assert.equal(controller.busy(), false);
  assert.deepEqual(statuses, ['被控端已启动应用。']);

  assert.equal(controller.launch(app.id), true);
  const pending = sent.at(-1);
  generation++;
  controller.refresh();
  assert.equal(controller.busy(), false);
  assert.deepEqual(controller.list(), []);
  await controller.receive({ ...pending, type: resultType, ok: true }, 120);
  assert.deepEqual(statuses, ['被控端已启动应用。', '直连中断，无法确认应用启动结果。']);
  route = false;
  await controller.receive({ type: 'remote-apps', version: 1, apps: [app] }, 120);
  assert.equal(controller.launch(app.id), false);
});

test('host suppresses deferred launch results after route invalidation and rejects request replay', async (t) => {
  let generation = 0;
  let time = 10;
  let launches = 0;
  const finish = Promise.withResolvers();
  const sent = [];
  const routeChanges = [];
  t.mock.method(performance, 'now', () => time);
  const host = makeRemoteApps({
    role: 'host', route: () => true, generation: () => generation, canLaunch: () => true,
    send: (packet) => sent.push(packet), changed() {}, status() {},
    setHostRoute: async (...value) => { routeChanges.push(value); return true; },
    readHostApps: async () => [app],
    launchHostApp: async () => { launches++; return finish.promise; }
  });
  t.after(() => host.close());
  const launch = { type: launchType, app: app.id, request: 'B'.repeat(21) + 'A' };
  await host.receive(launch, 110);
  assert.equal(launches, 0);
  host.refresh();
  const processing = host.receive(launch, 110);
  assert.equal(launches, 1);
  generation++;
  host.refresh();
  finish.resolve(true);
  await processing;
  assert.deepEqual(routeChanges, [[true, 1, 0], [true, 2, 1]]);
  time += 3_000;
  await host.receive(launch, 110);
  assert.equal(launches, 1);
  assert.equal(sent.some(({ type }) => type === resultType), false);
  host.close();
  assert.deepEqual(routeChanges.at(-1), [false, 3, 1]);
});
