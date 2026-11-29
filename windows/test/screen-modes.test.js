'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readScreenMode, readScreenModeCatalog, noScreenModes, captureMatchesScreenMode,
  chooseAdaptiveScreenMode } = require('../app/screen-modes');

test('screen mode catalogs admit only bounded, distinct Windows display sizes', () => {
  const current = { width: 1920, height: 1080 };
  const original = { width: 1280, height: 720 };
  const catalog = { display: '-101', current, original, modes: [current, original, { width: 1080, height: 1920 }] };
  assert.deepEqual(readScreenModeCatalog(catalog), catalog);
  assert.equal(readScreenModeCatalog({ ...catalog, display: 'monitor' }), null);
  assert.equal(readScreenModeCatalog({ ...catalog, modes: [current, current] }), null);
  assert.equal(readScreenModeCatalog({ ...catalog, current: null }), null);
  assert.equal(readScreenModeCatalog({ ...catalog, modes: Array(33).fill(current) }), null);
  for (const invalid of [{ width: 480, height: 480 }, { width: 7681, height: 480 }, { width: 4321, height: 6400 },
    { width: 720, height: 479 }, { width: 1280, height: 720.5 }, { width: '1280', height: 720 }]) {
    assert.equal(readScreenMode(invalid), null);
  }
  assert.equal(readScreenModeCatalog({ display: '', current: null, original: null, modes: [] }), noScreenModes);
  assert.equal(readScreenModeCatalog({ display: '', current, original: null, modes: [] }), null);
});

test('scaled video can confirm a display mode only at the new display aspect', () => {
  assert.equal(captureMatchesScreenMode(1280, 720, { width: 3840, height: 2160 }), true);
  assert.equal(captureMatchesScreenMode(720, 1280, { width: 2160, height: 3840 }), true);
  assert.equal(captureMatchesScreenMode(1920, 1080, { width: 1600, height: 1200 }), false);
  assert.equal(captureMatchesScreenMode(0, 0, { width: 1280, height: 720 }), false);
});

test('adaptive screen mode picks the closest matching aspect ratio and resolution', () => {
  const modes = [
    { width: 3840, height: 2160 },
    { width: 2560, height: 1600 },
    { width: 1920, height: 1080 },
    { width: 1600, height: 1200 },
    { width: 1280, height: 720 },
  ];
  assert.deepEqual(chooseAdaptiveScreenMode(modes, 1920, 1080), { width: 1920, height: 1080 });
  assert.deepEqual(chooseAdaptiveScreenMode(modes, 2560, 1600), { width: 2560, height: 1600 });
  assert.deepEqual(chooseAdaptiveScreenMode(modes, 1280, 960), { width: 1600, height: 1200 });
  assert.equal(chooseAdaptiveScreenMode([], 1920, 1080), null);
  assert.equal(chooseAdaptiveScreenMode(modes, 0, 1080), null);
});
