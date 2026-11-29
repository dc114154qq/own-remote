'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { setImmediate } = require('node:timers/promises');
const { createRemoteFolderBrowser, remotePreviewSource } = require('../app/remote-folder-ui');

const url = 'uu-preview://media/' + 'a'.repeat(32);
const files = [
  { id: 'a'.repeat(32), kind: 'file', name: 'still.PNG', size: 20 },
  { id: 'b'.repeat(32), kind: 'file', name: 'clip.webm', size: 100 },
  { id: 'c'.repeat(32), kind: 'file', name: 'diagram.svg', size: 20 }
];

test('preview sources accept only the exact internal URL and an allowlisted matching format', () => {
  assert.deepEqual(remotePreviewSource(files[0], { url, mime: 'image/png' }), { url, mime: 'image/png' });
  assert.equal(remotePreviewSource(files[0], { url, mime: 'image/svg+xml' }), null);
  assert.equal(remotePreviewSource(files[0], { url, mime: 'video/webm' }), null);
  assert.equal(remotePreviewSource(files[2], { url, mime: 'image/png' }), null);
  for (const source of [url + '?x', url + '#x', url.replace('media', 'user@media'), url.replace('uu-preview', 'file'),
    'https://example.test/image.png', 'data:image/png;base64,AA==']) {
    assert.equal(remotePreviewSource(files[0], { url: source, mime: 'image/png' }), null);
  }
});

test('inline preview keeps downloads, restores focus, and clears pending or loaded media on close', async (t) => {
  const ids = new Map();
  let focused;
  class Element extends EventTarget {
    constructor(tag = '') { super(); this.tag = tag; }
    hidden = true;
    children = [];
    dataset = {};
    attributes = new Map();
    setAttribute(name, value) { this.attributes.set(name, value); }
    getAttribute(name) { return this.attributes.get(name); }
    hasAttribute(name) { return this.attributes.has(name); }
    removeAttribute(name) { this.attributes.delete(name); }
    set src(value) { this.setAttribute('src', value); }
    set value(value) { this.setAttribute('value', value); }
    get value() { return this.getAttribute('value'); }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    querySelectorAll(tag) { return this.children.flatMap((child) => [...(child.tag === tag ? [child] : []), ...child.querySelectorAll(tag)]); }
    querySelector(tag) { return this.querySelectorAll(tag)[0]; }
    focus() { focused = this; }
    click() { this.dispatchEvent(new Event('click')); }
    pause() { this.paused = true; }
    load() { this.reloaded = true; }
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatchEvent(new Event('close')); }
  }
  const priorDocument = global.document;
  global.document = { createElement: (tag) => new Element(tag), getElementById(id) {
    if (!ids.has(id)) ids.set(id, new Element());
    return ids.get(id);
  } };
  t.after(() => { global.document = priorDocument; });
  const get = (id) => document.getElementById('remote-folder-' + id);
  const call = {};
  let savedFolder;
  let pending;
  let canceled = 0;
  const browser = createRemoteFolderBrowser({
    async list(owner, folder, filter) {
      assert.equal(owner, call);
      savedFolder = [folder, filter];
      return { entries: files, nextOffset: null };
    },
    download() { assert.fail('Preview must not invoke Download.'); },
    canPreview: (_owner, entry) => entry !== files[2],
    preview: (_owner, entry, progress) => new Promise((resolve) => { pending = { entry, progress, resolve }; }),
    cancelPreview() { canceled++; },
    cancel() {}, releaseInput() {}, accepted() {}
  });
  const action = (label) => get('entries').querySelectorAll('button').find((button) => button.getAttribute('aria-label') === label);
  browser.open(call);
  await setImmediate();
  assert.deepEqual(savedFolder, ['', 'all']);
  const photo = action('预览 still.PNG');
  assert.ok(action('下载 still.PNG'));
  assert.equal(action('预览 diagram.svg'), undefined);
  photo.click();
  assert.equal(get('list').hidden, true);
  assert.equal(focused, get('preview-back'));
  pending.progress(10, 20);
  assert.match(get('preview-status').textContent, /50%/);
  pending.resolve({ url, mime: 'image/png' });
  await setImmediate();
  get('preview-image').dispatchEvent(new Event('load'));
  assert.equal(get('preview-image').hidden, false);
  get('preview-back').click();
  assert.equal(get('preview-image').hasAttribute('src'), false);
  assert.equal(canceled, 1);
  assert.equal(focused, photo);

  action('预览 clip.webm').click();
  pending.resolve({ url, mime: 'video/webm' });
  await setImmediate();
  get('preview-video').dispatchEvent(new Event('loadedmetadata'));
  assert.equal(get('preview-video').hidden, false);
  browser.close(call);
  assert.equal(get('preview-video').hasAttribute('src'), false);
  assert.equal(get('preview-video').paused, true);
  assert.equal(get('preview-video').reloaded, true);

  browser.open(call);
  await setImmediate();
  action('预览 still.PNG').click();
  browser.close(call);
  pending.resolve({ url, mime: 'image/png' });
  await setImmediate();
  assert.equal(get('preview-image').hasAttribute('src'), false);
  assert.equal(get('preview').hidden, true);
  assert.equal(canceled, 3);
});
