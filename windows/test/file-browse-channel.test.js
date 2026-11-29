'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { makeFileBrowse, readBrowsePage } = require('../app/file-browse-channel');

const epoch = '1'.repeat(32);
const request = '2'.repeat(32);
const file = { id: '3'.repeat(32), kind: 'file', name: 'test.txt', size: 4 * 1024 ** 3 };

test('browse pages are bounded and allow sparse forward progress', () => {
  assert.deepEqual(readBrowsePage({ ok: true, entries: [file], nextOffset: 60 }, 0),
    { entries: [file], nextOffset: 60 });
  assert.deepEqual(readBrowsePage({ ok: true, entries: [], nextOffset: 120 }, 60), { entries: [], nextOffset: 120 });
  for (const packet of [
    { entries: [file], nextOffset: 61 }, { entries: [file], nextOffset: 0 },
    { entries: [file, file], nextOffset: null }, { entries: [{ ...file, name: '../hidden' }], nextOffset: null },
    { entries: [{ ...file, size: file.size + 1 }], nextOffset: null }
  ]) assert.equal(readBrowsePage({ ok: true, ...packet }, 0), null);
});

test('a correlated file offer must match metadata, live epoch and the pending request', async () => {
  const sent = [];
  const observed = [];
  const client = makeFileBrowse({ role: 'controller', ready: () => true, send: (packet) => sent.push(packet),
    changed: (enabled) => observed.push(enabled), token: () => request });
  await client.receive({ type: 'browse-state', v: 1, enabled: true, epoch }, 95);
  const answer = client.download(file);
  assert.equal(sent.at(-1).entry, file.id);
  assert.equal(client.acceptsOffer({ ...file, name: 'different.txt', browseRequest: request, browseEpoch: epoch }), false);
  assert.equal(client.acceptsOffer({ ...file, browseRequest: request, browseEpoch: '0'.repeat(32) }), false);
  assert.equal(client.acceptsOffer({ ...file, browseRequest: request, browseEpoch: epoch }), true);
  assert.equal(await answer, true);
  assert.equal(client.acceptsOffer({ ...file, browseRequest: request, browseEpoch: epoch }), false);
  const waiting = client.list('', 'all', 0);
  const renewedEpoch = '9'.repeat(32);
  await client.receive({ type: 'browse-state', v: 1, enabled: true, epoch: renewedEpoch }, 95);
  assert.equal(await waiting, null);
  assert.deepEqual(observed, [true, false, true]);
  const next = client.download(file);
  const offer = { ...file, browseRequest: request, browseEpoch: renewedEpoch };
  assert.equal(client.acceptsOffer(offer), false);
  assert.equal(client.acceptsOffer({ ...offer, id: '4'.repeat(22) }), true);
  assert.equal(await next, true);
  client.close();
});
