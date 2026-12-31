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

test('portable updates keep the original executable path and restore it on launch failure', async t => {
  const fs = require('node:fs/promises');
  const { replacePortable } = require('../app/portable-update');
  const root = await mkdtemp(path.join(os.tmpdir(), 'portable update '));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function fixture(folder, version) {
    await fs.mkdir(path.join(folder, 'resources/app/app'), { recursive: true });
    await fs.writeFile(path.join(folder, 'Own Remote.exe'), version);
    await fs.writeFile(path.join(folder, 'resources/app/app/main.js'), version);
    await fs.writeFile(path.join(folder, 'resources/app/package.json'),
      JSON.stringify({ name: 'own-remote-windows', main: 'app/main.js', version }));
  }
  await fixture(root, '1.0.13');
  await fs.writeFile(path.join(root, 'custom.txt'), 'keep');
  for (const fail of [true, false]) {
    const next = path.join(await mkdtemp(path.join(root, '.own-update-')), 'package');
    await fixture(next, '1.0.14');
    await fs.writeFile(path.join(next, 'new.dll'), 'new');
    const result = replacePortable(root, next, '1.0.14', async () => {
      if (fail) throw Error('failed launch');
    });
    if (fail) await assert.rejects(result, /failed launch/);
    else await result;
    for (const file of ['Own Remote.exe', 'resources/app/app/main.js']) {
      assert.equal(await readFile(path.join(root, file), 'utf8'), fail ? '1.0.13' : '1.0.14');
    }
    assert.equal(await readFile(path.join(root, 'custom.txt'), 'utf8'), 'keep');
    if (fail) await assert.rejects(fs.stat(path.join(root, 'new.dll')), { code: 'ENOENT' });
  }
});
