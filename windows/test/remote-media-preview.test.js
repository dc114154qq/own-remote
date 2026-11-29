'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const { test } = require('node:test');
const { openPreviewFile, createPreviewMedia, previewMime, verifyPreviewFile } = require('../app/remote-media-preview');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aXJcAAAAASUVORK5CYII=', 'base64');

test('private previews verify container and bound image dimensions, without a named cache file', async () => {
  const folder = await fs.mkdtemp(`${os.tmpdir()}/uu-preview-test-`);
  const file = await openPreviewFile(folder);
  try {
    assert.deepEqual(await fs.readdir(folder), []);
    await file.write(png, 0, png.length, 0);
    assert.equal(previewMime('photo.PNG'), 'image/png');
    assert.equal(previewMime('active.svg'), undefined);
    assert.equal(await verifyPreviewFile(file, png.length, 'image/png'), true);
    assert.equal(await verifyPreviewFile(file, png.length, 'video/mp4'), false);
    const oversized = Buffer.from(png);
    oversized.writeUInt32BE(16_385, 16);
    await file.write(oversized, 0, oversized.length, 0);
    assert.equal(await verifyPreviewFile(file, oversized.length, 'image/png'), false);
  } finally {
    await file.close();
    await fs.rmdir(folder);
  }
});

test('the private protocol serves media ranges only for the current authorized preview', async () => {
  let allowed = true;
  let closed = false;
  const media = createPreviewMedia((session) => session === 'room' && allowed);
  const handle = {
    async close() { closed = true; },
    async read(buffer, offset, length, position) {
      assert.equal(closed, false);
      return { bytesRead: png.copy(buffer, offset, position, position + length) };
    }
  };
  const info = media.publish({ session: 'room', id: 'file', handle, size: png.length, mime: 'image/png' });
  assert.match(info.url, /^uu-preview:\/\/media\/[a-f0-9]{32}$/);
  const request = (options, url = info.url) => media.serve(new Request(url, options));
  assert.equal(request({ method: 'HEAD' }).headers.get('Content-Length'), String(png.length));
  const part = request({ headers: { Range: 'bytes=2-6' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('Content-Range'), `bytes 2-6/${png.length}`);
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), png.subarray(2, 7));
  assert.equal(request({ headers: { Range: 'bytes=1000-' } }).status, 416);
  assert.equal(request({}, `${info.url}?anything`).status, 404);
  allowed = false;
  assert.equal(request().status, 404);
  media.close('room', 'file');
  assert.equal(closed, true);
  allowed = true;
  assert.equal(request().status, 404);
});
