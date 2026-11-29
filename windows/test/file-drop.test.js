'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { setImmediate, setTimeout: delay } = require('node:timers/promises');
const fileTransferSource = path.join(__dirname, '../app/file-transfer.js');

async function openTransfer(isPermitted, dialog) {
  const source = await fs.readFile(fileTransferSource, 'utf8');
  const fileTransferModule = { exports: {} };
  vm.runInNewContext(source, {
    require: (name) => name === 'electron' ? { dialog, app: { getPath: () => os.tmpdir() } } :
      require(name.startsWith('.') ? path.resolve(path.dirname(fileTransferSource), name) : name),
    module: fileTransferModule, Buffer, AbortController
  }, { filename: fileTransferSource });
  const { FileTransfer } = fileTransferModule.exports;
  return new FileTransfer(() => undefined, isPermitted);
}

test('a new authorized session resumes only its own staged bytes and verifies them before publishing', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'uu-file-resume-'));
  const target = path.join(root, 'large.bin');
  const sessions = new Map([['initial', 'owner'], ['reconnected', 'owner'], ['other', 'other-owner']]);
  const transfer = await openTransfer((session) => sessions.get(session), {
    showSaveDialog: () => ({ canceled: false, filePath: target })
  });
  t.after(async () => {
    for (const session of sessions.keys()) await transfer.close(session);
    for (const name of await fs.readdir(root)) await fs.unlink(path.join(root, name));
    await fs.rmdir(root);
  });
  const content = Buffer.from('a complete verified file');
  const file = { id: 'A'.repeat(22), name: 'large.bin', size: content.length,
    sha256: createHash('sha256').update(content).digest('hex') };
  assert.equal((await transfer.startReceive('initial', file)).offset, 0);
  await transfer.write('initial', file.id, 0, content.subarray(0, 8).toString('base64'));
  await transfer.close('initial');
  assert.equal((await transfer.startReceive('other', file)).offset, 0);
  await transfer.close('other');
  const retry = { ...file, id: 'B'.repeat(22) };
  assert.equal((await transfer.startReceive('reconnected', retry)).offset, 8);
  await assert.rejects(transfer.write('reconnected', retry.id, 0, 'ag=='), /区段无效/);
  await transfer.write('reconnected', retry.id, 8, content.subarray(8).toString('base64'));
  await transfer.finish('reconnected', retry.id);
  assert.deepEqual(await fs.readFile(target), content);
  assert.equal((await fs.readdir(root)).filter((name) => name.startsWith('.uu-part-')).length, 1);
});

test('a revoked device cannot publish its staged file and a retry cannot overwrite a new destination', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'uu-file-destination-'));
  const target = path.join(root, 'data.bin');
  let allowed = true;
  const transfer = await openTransfer(() => allowed && 'owner', {
    showSaveDialog: () => ({ canceled: false, filePath: target })
  });
  t.after(async () => {
    await transfer.close('active');
    for (const name of await fs.readdir(root)) await fs.unlink(path.join(root, name));
    await fs.rmdir(root);
  });
  const file = { id: 'A'.repeat(22), name: 'data.bin', size: 1,
    sha256: createHash('sha256').update('a').digest('hex') };
  await transfer.startReceive('active', file);
  await transfer.write('active', file.id, 0, 'YQ==');
  const finishing = transfer.finish('active', file.id);
  allowed = false;
  await assert.rejects(finishing, /未授权/);
  await assert.rejects(fs.stat(target), { code: 'ENOENT' });
  await transfer.close('active');
  allowed = true;
  assert.equal((await transfer.startReceive('active', file)).offset, 1);
  await fs.writeFile(target, 'local content');
  await assert.rejects(transfer.finish('active', file.id), { code: 'EEXIST' });
  assert.equal(await fs.readFile(target, 'utf8'), 'local content');
});

test('dropped files obey session authorization and use the regular verified read path', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'uu-file-'));
  const filename = path.join(temp, '拖入.txt');
  const contents = Buffer.from('file drop transfer');
  const transfer = await openTransfer((session) => session === 'allowed');
  t.after(async () => {
    await transfer.close('allowed');
    await fs.unlink(filename);
    await fs.rmdir(temp);
  });
  await fs.writeFile(filename, contents);

  await assert.rejects(transfer.newDroppedSend('other', filename), /未授权/);
  assert.throws(() => transfer.newDroppedSend('allowed', 'relative.txt'), /无效/);
  await assert.rejects(transfer.newDroppedSend('allowed', temp), /普通文件/);
  const file = await transfer.newDroppedSend('allowed', filename);
  assert.equal(file.name, '拖入.txt');
  assert.equal(file.size, contents.length);
  assert.equal(file.sha256, createHash('sha256').update(contents).digest('hex'));
  await assert.rejects(transfer.newDroppedSend('allowed', filename), /已有发送任务/);
  assert.deepEqual(Buffer.from(await transfer.read('allowed', file.id, 0), 'base64'), contents);
  await transfer.close('allowed', 'send', file.id);
  assert.throws(() => transfer.read('allowed', file.id, 0), /读取范围无效/);
});

test('native multiselect yields bounded session-owned offers and skips changed sources', async (t) => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'uu-pick-'));
  const first = path.join(temp, '首个.txt');
  const changed = path.join(temp, 'changed.txt');
  const last = path.join(temp, 'empty.txt');
  const overLimit = path.join(temp, 'ignored.txt');
  const contents = Buffer.from('verified selection');
  const filenames = [first, first, temp, changed, last, ...Array(27).fill(first), overLimit];
  const dialog = {
    calls: [],
    async showOpenDialog(_window, options) {
      this.calls.push(Array.from(options.properties));
      return { canceled: false, filePaths: filenames };
    }
  };
  const transfer = await openTransfer((session) => session === 'allowed' || session === 'another', dialog);
  t.after(async () => {
    await transfer.close('allowed');
    await transfer.close('another');
    await Promise.all([first, changed, last, overLimit].map((filename) => fs.rm(filename, { force: true })));
    await fs.rmdir(temp);
  });
  await Promise.all([fs.writeFile(first, contents), fs.writeFile(changed, 'before'),
    fs.writeFile(last, ''), fs.writeFile(overLimit, 'over the selection limit')]);

  await assert.rejects(transfer.pickSend('unknown'), /未授权/);
  assert.equal(dialog.calls.length, 0);
  const { count, skipped } = await transfer.pickSend('allowed');
  assert.deepEqual(dialog.calls, [['openFile', 'multiSelections']]);
  assert.equal(count, 3);
  assert.equal(skipped, 30);
  await assert.rejects(transfer.pickSend('allowed'), /已有发送任务/);
  await assert.rejects(transfer.newSend('allowed'), /已有发送任务/);
  assert.equal(await transfer.pickNext('another'), null);
  transfer.cancelPick('another');

  const offer = await transfer.pickNext('allowed');
  assert.deepEqual(Object.keys(offer).sort(), ['id', 'name', 'sha256', 'size']);
  assert.equal(offer.name, '首个.txt');
  assert.equal(offer.sha256, createHash('sha256').update(contents).digest('hex'));
  assert.deepEqual(Buffer.from(await transfer.read('allowed', offer.id, 0), 'base64'), contents);
  await assert.rejects(transfer.pickNext('allowed'), /已有发送任务/);
  await transfer.close('allowed', 'send', offer.id);

  await fs.writeFile(changed, 'changed since selection');
  assert.equal((await transfer.pickNext('allowed')).skipped, 1);
  const finalOffer = await transfer.pickNext('allowed');
  assert.equal(finalOffer.name, 'empty.txt');
  assert.equal(finalOffer.size, 0);
  await transfer.close('allowed', 'send', finalOffer.id);
  assert.equal(await transfer.pickNext('allowed'), null);
  const singleOffer = await transfer.newSend('allowed');
  assert.equal(singleOffer.name, '首个.txt');
  assert.deepEqual(dialog.calls.at(-1), ['openFile']);
  await transfer.close('allowed', 'send', singleOffer.id);

  await transfer.pickSend('allowed');
  const interrupted = await transfer.pickNext('allowed');
  await transfer.close('allowed');
  assert.throws(() => transfer.read('allowed', interrupted.id, 0), /读取范围无效/);
  assert.equal(await transfer.pickNext('allowed'), null);
  assert.equal(await transfer.pickNext('another'), null);
  assert.equal((await transfer.pickSend('another')).count, 3);
  assert.equal((await transfer.pickNext('another')).name, '首个.txt');
});

test('disconnect discards a pending native selection even if its dialog returns later', async () => {
  const dialogs = [];
  const transfer = await openTransfer((session) => session === 'allowed', {
    showOpenDialog: () => new Promise((resolve) => dialogs.push(resolve))
  });
  const stale = transfer.pickSend('allowed');
  await transfer.close('allowed');
  const replacement = transfer.pickSend('allowed');
  dialogs[0]({ canceled: false, filePaths: ['untrusted-after-disconnect'] });
  assert.equal((await stale).count, 0);
  await assert.rejects(transfer.pickSend('allowed'), /已有发送任务/);
  dialogs[1]({ canceled: true, filePaths: [] });
  assert.equal((await replacement).count, 0);
  assert.equal(await transfer.pickNext('allowed'), null);
});

async function until(condition) {
  const deadline = performance.now() + 1000;
  while (performance.now() < deadline) {
    if (condition()) return;
    await delay(1);
  }
  assert.fail('Expected state transition did not complete');
}

async function transferClientSource() {
  const app = path.join(__dirname, '../app');
  const sources = await Promise.all(['folder-client.js', 'transfer-client.js'].map((name) =>
    fs.readFile(path.join(app, name), 'utf8')));
  return sources.join('\n') + '\nmakeFileSession';
}

test('drop queue offers files in order, skips invalid entries and stops on disconnect', async () => {
  const exposed = [];
  const messages = [];
  const closed = [];
  const statuses = [];
  let allowed = false;
  const channel = {
    readyState: 'open', bufferedAmount: 0,
    send: (raw) => messages.push(JSON.parse(raw))
  };
  const create = vm.runInNewContext(await transferClientSource(), {
    setTimeout, window: { remote: {
      closeFile: async (...args) => closed.push(args),
      readFileChunk: async () => 'Zg=='
    } }
  });
  const makeFile = (index) => ({ id: String(index).repeat(22), name: `file${index}.txt`, size: 1, sha256: 'a'.repeat(64) });
  const files = [makeFile(1), null, makeFile(2), makeFile(3)];
  const session = create({ channel, session: 'allowed', isPermitted: () => allowed, onChange() {},
    onStatus: (description) => statuses.push(description) });
  const batch = { count: files.length, skipped: 0, takeNext: async (id) => {
    assert.equal(id, 'allowed');
    const next = files[exposed.length];
    exposed.push(next);
    return next;
  } };
  const receive = (message) => channel.onmessage({ data: JSON.stringify(message) });

  await assert.rejects(session.drop(batch), /未就绪/);
  assert.equal(exposed.length, 0);
  allowed = true;
  await session.drop(batch);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].id, files[0].id);
  assert.equal(exposed.length, 1);
  receive({ type: 'resume', id: files[0].id, offset: 0 });
  await until(() => messages.some((message) => message.type === 'chunk'));
  receive({ type: 'done', id: files[0].id });
  await until(() => messages.some((message) => message.id === files[2].id));
  assert.equal(exposed.length, 3);
  assert.ok(statuses.some((text) => /已跳过 1 个/.test(text)));
  assert.deepEqual(closed[0], ['allowed', 'send', files[0].id]);

  session.close();
  receive({ type: 'cancel', id: files[2].id });
  await setImmediate();
  assert.equal(exposed.length, 3);
  assert.deepEqual(closed.at(-1), ['allowed']);
});

test('native selection advances after a declined file and skips a missing queued file', async () => {
  const messages = [];
  const statuses = [];
  const cancelled = [];
  const makeFile = (digit) => ({ id: digit.repeat(22), name: `file${digit}.txt`, size: 0, sha256: 'a'.repeat(64) });
  const first = makeFile('1');
  const last = makeFile('3');
  const picks = [first, { skipped: 1 }, last];
  const create = vm.runInNewContext(await transferClientSource(), { window: { remote: {
    pickFiles: async () => ({ count: 3, skipped: 0 }),
    pickNextFile: async () => picks.shift(),
    cancelFilePick: async (id) => cancelled.push(id),
    closeFile: async () => {}
  } } });
  const channel = { readyState: 'open', send: (raw) => messages.push(JSON.parse(raw)) };
  const transfer = create({ channel, session: 'allowed', isPermitted: () => true,
    onChange() {}, onStatus: (text) => statuses.push(text) });
  const receive = (packet) => channel.onmessage({ data: JSON.stringify(packet) });

  await transfer.choose();
  assert.equal(picks.length, 2, 'Only the first file is opened before the receiver responds');
  assert.equal(messages[0].id, first.id);
  await assert.rejects(transfer.choose(), /已有任务/);
  receive({ type: 'cancel', id: first.id });
  await until(() => messages.length === 2);
  assert.equal(messages[1].id, last.id);
  assert.ok(statuses.at(-1).includes('已跳过 2 个'));
  transfer.close();
  assert.deepEqual(cancelled, ['allowed']);
});

test('viewing mode rejects new file offers and lets an admitted file finish', async () => {
  const messages = [];
  const received = [];
  let canStart = true;
  const create = vm.runInNewContext(await transferClientSource(), { window: { remote: {
    async receiveFile(_session, file) { received.push(file.id); return { offset: 0 }; },
    async writeFileChunk() { return 1; },
    async finishFile() {},
    async closeFile() {}
  } } });
  const channel = { readyState: 'open', send: (raw) => messages.push(JSON.parse(raw)) };
  const transfer = create({ channel, session: 'allowed', isPermitted: () => true,
    canStart: () => canStart, onChange() {}, onStatus() {} });
  const receive = (message) => channel.onmessage({ data: JSON.stringify(message) });
  const offer = (id) => receive({ type: 'offer', id, name: 'file.txt', size: 1, sha256: 'a'.repeat(64) });
  const admitted = '1'.repeat(22);
  const newOffer = '2'.repeat(22);

  offer(admitted);
  await until(() => messages.some(({ type }) => type === 'resume'));
  canStart = false;
  assert.equal(transfer.canDrop(), false);
  receive({ type: 'chunk', id: admitted, offset: 0, bytes: 'Zg==' });
  offer(newOffer);
  await until(() => messages.some(({ type, id }) => type === 'cancel' && id === newOffer));
  assert.ok(messages.some(({ type, id }) => type === 'done' && id === admitted));
  assert.deepEqual(received, [admitted]);

  canStart = true;
  offer(newOffer);
  await until(() => messages.some(({ type, id }) => type === 'resume' && id === newOffer));
  assert.deepEqual(received, [admitted, newOffer]);
  transfer.close();
});

test('file queue leaves room for bidirectional data and acknowledgments while bounding buffered messages', async () => {
  const source = await transferClientSource();
  for (const [packetCount, padding, shouldClose] of [[32, '', false], [41, '', true], [18, 'x'.repeat(130_000), true]]) {
    let decide;
    let closed = false;
    const messages = [];
    const create = vm.runInNewContext(source, { window: { remote: {
      receiveFile: () => new Promise((resolve) => { decide = resolve; }),
      async closeFile() {}
    } } });
    const channel = {
      readyState: 'open',
      send: (raw) => messages.push(JSON.parse(raw)),
      close() { closed = true; this.readyState = 'closed'; }
    };
    const transfer = create({ channel, session: 'allowed', isPermitted: () => true, onChange() {}, onStatus() {} });
    const id = 'Z'.repeat(22);
    channel.onmessage({ data: JSON.stringify({ type: 'offer', id, name: 'file.bin', size: 1, sha256: 'a'.repeat(64) }) });
    await until(() => Boolean(decide));
    // Oversized frames are dropped before entering the receive queue.
    channel.onmessage({ data: 'x'.repeat(140_001) });
    const packet = JSON.stringify({ type: 'ack', id, offset: 32768, padding });
    for (let i = 0; i < packetCount; i++) channel.onmessage({ data: packet });
    assert.equal(closed, shouldClose);
    decide({ offset: 0 });
    if (!shouldClose) await until(() => messages.some(({ type }) => type === 'resume'));
    transfer.close();
  }
});
