'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createHash } = require('node:crypto');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { releaseOffer, downloadRelease } = require('../app/app-update');

function publishedWindowsRelease(version, data) {
  const name = 'Own-Remote-' + version + '-win-x64.zip';
  return { tag_name: 'v' + version, prerelease: false, draft: false, assets: [{
    name, state: 'uploaded', size: data.length,
    browser_download_url: 'https://github.com/dc114154qq/own-remote/releases/download/v' + version + '/' + name,
    digest: 'sha256:' + createHash('sha256').update(data).digest('hex')
  }] };
}

test('only a newer stable release with the exact Windows asset and SHA-256 can be offered', () => {
  const release = publishedWindowsRelease('1.10.0', Buffer.from('fixture'));
  assert.equal(releaseOffer(release, '1.9.8').version, '1.10.0');
  assert.equal(releaseOffer(release, '1.10.0'), null);
  assert.equal(releaseOffer(release, '2.0.0'), null);
  assert.throws(() => releaseOffer({ ...release, prerelease: true }, '1.9.8'));
  assert.throws(() => releaseOffer({ ...release, assets: [] }, '1.9.8'));
  release.assets[0].browser_download_url = 'https://example.com/incorrect.zip';
  assert.throws(() => releaseOffer(release, '1.9.8'));
});

test('update download follows approved HTTPS redirects and checks the actual bytes before returning', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'own-remote-update-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const data = Buffer.from('fixture');
  const offer = releaseOffer(publishedWindowsRelease('1.10.0', data), '1.9.8');
  const destination = path.join(directory, 'good.zip');
  const cdn = 'https://release-assets.githubusercontent.com/fixture';
  const request = async (url) => url.href === offer.url ? Response.redirect(cdn) : new Response(data);
  await downloadRelease(offer, destination, request);
  assert.deepEqual(await readFile(destination), data);
  await assert.rejects(downloadRelease(offer, path.join(directory, 'changed.zip'), async () => new Response('changed')), /SHA-256/);
  await assert.rejects(downloadRelease(offer, path.join(directory, 'wrong-origin.zip'),
    async () => Response.redirect('https://example.com/fixture')), /下载地址无效/);
});
