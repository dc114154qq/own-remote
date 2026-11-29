'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const vm = require('node:vm');
const { isDisplayModeSize, screenModeCatalog } = require('../app/display-modes');

const wide = { width: 2560, height: 1440 };
const hd = { width: 1920, height: 1080 };
const catalog = { current: wide, original: null, modes: [wide, hd] };

test('display mode limits admit rotated physical dimensions and bounded public catalogs', () => {
  assert.equal(isDisplayModeSize(480, 640), true);
  assert.equal(isDisplayModeSize(4320, 7680), true);
  assert.equal(isDisplayModeSize(480, 630), false);
  assert.equal(isDisplayModeSize(4330, 7680), false);
  assert.equal(isDisplayModeSize(480.5, 640), false);
  assert.equal(isDisplayModeSize('480', 640), false);
  assert.deepEqual(screenModeCatalog({ ...catalog, nativeName: 'hidden' }), catalog);
  assert.equal(screenModeCatalog({ ...catalog, modes: [wide, wide] }), null);
  assert.equal(screenModeCatalog({ ...catalog, modes: [hd] }), null);
  assert.equal(screenModeCatalog({ ...catalog, original: { width: 640, height: 480 } }), null);
  assert.equal(screenModeCatalog({ ...catalog, modes: Array(33).fill(hd) }), null);
});

test('display guardian receives bounded physical geometry, serializes commands, and closes its pipe for native rollback', async () => {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  let launches = 0;
  let writes = '';
  const filename = path.join(__dirname, '../app/display-modes.js');
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
    module, setTimeout, clearTimeout,
    require(name) {
      assert.equal(name, 'node:child_process');
      return { spawn(exe, args, options) {
        launches++;
        assert.equal(exe, 'helper.exe');
        assert.equal(args[0], '--display-modes');
        assert.equal(options.detached, true);
        return child;
      } };
    }
  }, { filename });
  child.stdin.setEncoding('utf8');
  child.stdin.on('data', (data) => { writes += data; });
  const open = module.exports.openDisplayModeGuardian;
  assert.equal(open('helper.exe', { x: 99999999, y: 0, ...wide }), null);
  const guardian = open('helper.exe', { x: -2560, y: 0, ...wide });
  assert.equal(launches, 1);

  const first = guardian.catalog();
  assert.equal(writes, '-2560 0 2560 1440\ncatalog\n');
  assert.equal(await guardian.prepare(hd.width, hd.height), false);
  const record = JSON.stringify(catalog);
  child.stdout.write(record.slice(0, 20));
  child.stdout.write(record.slice(20) + '\r\n');
  assert.equal(JSON.stringify(await first), record);

  const prepare = guardian.prepare(hd.width, hd.height);
  assert.equal(writes, '-2560 0 2560 1440\ncatalog\nprepare 1920 1080\n');
  child.stdout.write('true\n');
  assert.equal(await prepare, true);
  const refused = guardian.commit();
  child.stdout.write('null\r\n');
  assert.equal(await refused, null);
  const commit = guardian.commit();
  const eof = new Promise((resolve) => child.stdin.once('end', resolve));
  guardian.stop();
  await eof;
  assert.equal(await commit, undefined);
  assert.equal(writes.endsWith('commit\n'), true);
  child.emit('close');
  await guardian.closed;
  assert.equal(await guardian.catalog(), null);
});
