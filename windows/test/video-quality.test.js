'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { autoQuality, defaultVideoFrameRate, maxCustomBitrateKbps, qualityResolutions, verifiedQuality, usesAutoQuality,
  startupVideoQuality, confirmedStartupQuality, videoQualityChoice, updateVideoQualityChoice, presetBitrateLimit, hdrFrameSize, hdrStreamSettings,
  verifiedQualityPreference, controllerQualityForHost, customBitrateCapability, customBitrateProgress, customBitrateAt,
  inspectColorNegotiation, formatColorFeedback, makeQualityRequests, automaticResolutionAfterSlowFrames } = require('../app/video-quality');

const standard = { width: 1280, height: 720, fps: 60, bitrateKbps: 4000 };
const fine = { width: 1920, height: 1080, fps: 30, bitrateKbps: 8000 };
const primary = 'https://example.test';
const secondary = 'https://other.test';
const first = 'AAAAAAAAAAAAAAAAAAAAAA';
const second = 'AAAAAAAAAAAAAAAAAAAAAQ';

test('automatic resolution only falls after sustained encoding lag on an active source', () => {
  const slow = { width: 1920, height: 1080, streamId: 'sender', captureFps: 60, encodeFps: 36 };
  const firstSample = automaticResolutionAfterSlowFrames(null, slow, 1000);
  assert.equal(automaticResolutionAfterSlowFrames(firstSample, slow, 1100), firstSample);
  const secondSample = automaticResolutionAfterSlowFrames(firstSample, slow, 2400);
  assert.equal(secondSample.ceiling, null);
  assert.equal(automaticResolutionAfterSlowFrames(secondSample, slow, 3800).ceiling, 720);
  assert.equal(automaticResolutionAfterSlowFrames(secondSample, slow, 6000).samples, 1);
  assert.equal(automaticResolutionAfterSlowFrames(secondSample, { ...slow, streamId: 'replacement' }, 3800).samples, 1);
  assert.equal(automaticResolutionAfterSlowFrames(secondSample, { ...slow, captureFps: 2, encodeFps: 1 }, 3800), null);
  assert.equal(automaticResolutionAfterSlowFrames(secondSample, { ...slow, encodeFps: 55 }, 3800), null);
  assert.equal(automaticResolutionAfterSlowFrames(secondSample, { ...slow, width: 1280, height: 720 }, 3800), null);
});

test('quality validation and automatic reset are scoped to the specified host and origin', () => {
  assert.equal(verifiedQuality({ ...standard, height: 1080 }), undefined);
  assert.equal(verifiedQuality({ ...standard, fps: '60' }), undefined);
  assert.equal(verifiedQuality({ ...standard, bitrateKbps: 65536 }), undefined);
  assert.equal(videoQualityChoice(undefined, primary, 'a'), null);
  assert.equal(videoQualityChoice({ [primary]: { a: { ...standard, fps: 45 }, b: autoQuality } }, primary, 'a'), null);
  const firstHost = updateVideoQualityChoice(undefined, primary, 'a', standard);
  const secondHost = updateVideoQualityChoice(firstHost, primary, 'b', fine);
  const bothOrigins = updateVideoQualityChoice(secondHost, secondary, 'a', fine);
  const reset = updateVideoQualityChoice(bothOrigins, primary, 'a', autoQuality);
  assert.equal(videoQualityChoice(reset, primary, 'a'), null);
  assert.deepEqual(videoQualityChoice(reset, primary, 'b'), fine);
  assert.deepEqual(videoQualityChoice(reset, secondary, 'a'), fine);
  assert.deepEqual(videoQualityChoice(bothOrigins, primary, 'a'), standard);
});

test('custom requests and remembered startup settings obey the advertised whole-Mbps limit', () => {
  for (const bitrateKbps of [1000, 30000, maxCustomBitrateKbps]) {
    const custom = { ...fine, bitrateKbps };
    assert.deepEqual(verifiedQuality(custom), custom);
    assert.deepEqual(startupVideoQuality(custom), custom);
  }
  for (const bitrateKbps of [-1000, '30000', 30000.25, 30500, maxCustomBitrateKbps + 1000]) {
    assert.equal(verifiedQuality({ ...fine, bitrateKbps }), undefined);
    assert.equal(startupVideoQuality({ ...fine, bitrateKbps }), undefined);
  }
});

test('the custom control follows Windows Qt floor stops and clamps to the signed whole-Mbps limit', () => {
  assert.equal(customBitrateCapability(0), undefined);
  assert.equal(customBitrateCapability(17500), undefined);
  assert.equal(customBitrateCapability(500_000), 100_000);
  assert.equal(customBitrateProgress(1_000), 0);
  assert.equal(customBitrateProgress(20_000), 19);
  assert.equal(customBitrateProgress(21_000), 19);
  assert.equal(customBitrateProgress(24_000), 19);
  assert.equal(customBitrateProgress(25_000), 20);
  assert.equal(customBitrateProgress(30_000), 21);
  assert.equal(customBitrateAt(21, 100_000), 30_000);
  assert.equal(customBitrateProgress(72_000), 29);
  assert.equal(customBitrateAt(customBitrateProgress(72_000), 72_000), 70_000);
  assert.equal(customBitrateProgress(100_000), 35);
  assert.equal(customBitrateAt(35, 100_000), 100_000);
  assert.equal(customBitrateProgress(109_000), 35);
  assert.equal(customBitrateProgress(110_000), 36);
  assert.equal(customBitrateProgress(249_000), 45);
  assert.equal(customBitrateProgress(250_000), 46);
  assert.equal(customBitrateProgress(400_000), 49);
  assert.equal(customBitrateProgress(401_000), 50);
  assert.equal(customBitrateAt(50, 450_000), 450_000);
  const choice = { ...fine, bitrateKbps: 30_000, lastCustomBitrateKbps: 30_000, lastPreset: 'hd' };
  assert.deepEqual(controllerQualityForHost(choice, true, 17_000), { ...fine, bitrateKbps: 17_000 });
  assert.deepEqual(controllerQualityForHost(choice, true, undefined), { ...fine, bitrateKbps: 0, preset: 'hd' });
  assert.deepEqual(controllerQualityForHost(choice, false, undefined), { ...fine, bitrateKbps: 0 });
});

test('remembering both mode values survives switching and stays out of the wire request', () => {
  const rememberedAuto = { ...autoQuality, lastPreset: 'auto', lastCustomBitrateKbps: 72_000 };
  const choices = updateVideoQualityChoice(undefined, primary, 'a', rememberedAuto);
  assert.deepEqual(videoQualityChoice(choices, primary, 'a'), rememberedAuto);
  assert.equal(startupVideoQuality(rememberedAuto), undefined);
  const selected = { ...fine, bitrateKbps: 0, preset: 'bluray' };
  const preference = { ...selected, lastPreset: 'bluray', lastCustomBitrateKbps: 72_000 };
  assert.equal(verifiedQualityPreference({ ...preference, lastPreset: 'hd' }), undefined);
  const requests = makeQualityRequests();
  assert.equal(requests.begin(preference, first, true, 0, (packet) => {
    assert.deepEqual(packet, { type: 'quality', ...selected, request: first });
    return true;
  }), true);
  const ack = requests.accept({ ...selected, request: first, ok: true }, 10);
  assert.deepEqual(ack.quality, selected);
  assert.deepEqual(ack.preference, preference);
});

test('the extracted Windows and Android preset table selects by pixel area and FPS boundaries', () => {
  assert.equal(presetBitrateLimit('fast', 1920, 1080, 30), 950_000);
  assert.equal(presetBitrateLimit('fast', 1920, 1080, 31), 1_425_000);
  assert.equal(presetBitrateLimit('general', 1919, 1080, 60), 5_225_000);
  assert.equal(presetBitrateLimit('general', 1080, 1920, 60), 7_125_000);
  assert.equal(presetBitrateLimit('hd', 2560, 1440, 90), 38_000_000);
  assert.equal(presetBitrateLimit('bluray', 3840, 2160, 120), 61_750_000);
  assert.equal(presetBitrateLimit('bluray', 3840, 2160, 144), 66_500_000);
  assert.equal(presetBitrateLimit('unknown', 1920, 1080, 60), undefined);
  assert.equal(presetBitrateLimit('hd', 0, 1080, 60), undefined);

  const preset = { ...autoQuality, preset: 'hd' };
  assert.deepEqual(startupVideoQuality(preset), preset);
  assert.equal(usesAutoQuality(preset), false);
  assert.equal(verifiedQuality({ ...preset, preset: 'constructor' }), undefined);
  assert.equal(verifiedQuality({ ...preset, bitrateKbps: 30_000 }), undefined);
});

test('HDR decoder dimensions follow the native even-sized frame for either orientation', () => {
  assert.deepEqual(hdrFrameSize(2560, 1600, 1440), { encodedWidth: 2304, encodedHeight: 1440 });
  assert.deepEqual(hdrFrameSize(1600, 2560, 1080), { encodedWidth: 1080, encodedHeight: 1728 });
  assert.deepEqual(hdrFrameSize(1365, 767, 1440), { encodedWidth: 1364, encodedHeight: 766 });
});

test('HDR bitrate uses the actual source dimensions and receiver resolution limit', () => {
  assert.deepEqual(hdrStreamSettings({ preset: 'bluray' }, 2560, 1440, 2160),
    { fps: 60, bitrate: 38_000_000, height: 2160 });
  assert.deepEqual(hdrStreamSettings({ preset: 'hd', height: 1440 }, 2560, 1440, 1080),
    { fps: 60, bitrate: 13_300_000, height: 1080 });
  assert.deepEqual(hdrStreamSettings({ preset: 'hd', height: 1440, fps: 30 }, 1440, 2560, 1440),
    { fps: 30, bitrate: 11_400_000, height: 1440 });
  assert.deepEqual(hdrStreamSettings({ bitrateKbps: 50000 }, 3840, 2160, 2160),
    { fps: 60, bitrate: 40_000_000, height: 2160 });
});

test('remembered encoding limits apply before the signed answer and a refused preset falls back', async () => {
  const source = fs.readFileSync(require.resolve('../app/renderer.js'), 'utf8');
  const encodingCode = source.slice(source.indexOf('async function setHostEncoding('), source.indexOf('async function activeOutboundVideoCodec('));
  const startCode = source.slice(source.indexOf('const h264EncodingResults ='), source.indexOf('async function setHostEncoding(')) +
    source.slice(source.indexOf('function createLockedMedia('), source.indexOf('const events = {'));
  for (const mode of ['ready', 'after-description', 'refused']) {
    const events = [];
    const track = { kind: 'video', getSettings: () => ({ width: 1920, height: 1080 }) };
    const stream = { getTracks: () => [track], getVideoTracks: () => [track], getAudioTracks: () => [] };
    let params = { encodings: [{}] };
    let hasLocalDescription = false;
    let codecPreferenceUpdates = 0;
    const sender = {
      track,
      getParameters: () => mode === 'after-description' && !hasLocalDescription ? { encodings: [] } : structuredClone(params),
      async setParameters(value) {
        const [{ maxBitrate }] = value.encodings;
        events.push(['configure', maxBitrate]);
        if (mode === 'refused' && maxBitrate === 4_000_000) throw Error('Refused preset');
        params = value;
      }
    };
    const rtc = {
      async setRemoteDescription() {},
      getTransceivers: () => [{ sender, mid: '0', receiver: { track } }],
      addTrack: () => sender,
      async createAnswer() { return { type: 'answer', sdp: 'answer' }; },
      async setLocalDescription(value) {
        events.push(['set-local', params.encodings[0].maxBitrate]);
        hasLocalDescription = true;
        this.localDescription = value;
      }
    };
    const call = { id: 'test-room', rtc, directPathVerified: true };
    const sandbox = {
      current: call,
      createCall: () => call,
      clearDeviceShortcut() {},
      noteDescriptionCandidates() {},
      acquireCapture: async () => stream,
      flushIncoming: async () => {},
      preferHardwareVideoCodecs() { codecPreferenceUpdates++; },
      watchHostVideoTrack() {},
      maxPreviewSlots: 4,
      tuneVideoSdp: (sdp) => sdp,
      sendHostDisplays() {},
      syncHostCursor() {},
      autoQuality, defaultVideoFrameRate, usesAutoQuality, startupVideoQuality, presetBitrateLimit, qualityResolutions,
      api: {
        close: () => assert.fail('The preset must not close the session'),
        async setNativeCaptureFrameRate({ id, token, fps }) { events.push(['capture-rate', id, token, fps]); return true; }
      },
      async publish() {
        events.push(['publish', params.encodings[0].maxBitrate]);
        return {};
      }
    };
    const { startHost, setHostEncoding } = vm.runInNewContext(`${encodingCode}\n${startCode}\n({ startHost, setHostEncoding })`, sandbox);
    await startHost({ id: 'test-room', sdp: 'offer', permissions: ['view'], initialQuality: standard });
    switch (mode) {
      case 'ready':
        assert.deepEqual(events, [['configure', 4_000_000], ['set-local', 4_000_000], ['publish', 4_000_000]]);
        break;
      case 'after-description':
        assert.deepEqual(events, [['set-local', undefined], ['configure', 4_000_000], ['publish', 4_000_000]]);
        break;
      case 'refused':
        assert.deepEqual(events, [['configure', 4_000_000], ['set-local', undefined], ['configure', 4_000_000],
          ['configure', 12_000_000], ['publish', 12_000_000]]);
        assert.equal(call.lastQuality, undefined);
        continue;
    }
    assert.deepEqual(call.lastQuality, standard);
    assert.equal(params.encodings[0].scaleResolutionDownBy, 1.5);
    assert.equal(params.encodings[0].maxFramerate, 60);
    assert.equal(await setHostEncoding(call, standard), true);
    assert.equal(events.at(-1)[0], 'publish');
    const sdrPreferenceUpdates = codecPreferenceUpdates;
    const sdrEncodingUpdates = events.length;
    assert.equal(await setHostEncoding(call, { ...standard, hdr: true }), true);
    assert.equal(track.contentHint, 'motion');
    assert.equal(codecPreferenceUpdates, sdrPreferenceUpdates);
    assert.equal(events.length, sdrEncodingUpdates);
    assert.equal(await setHostEncoding(call, { width: 1280, height: 720, fps: 60, bitrateKbps: 0, preset: 'general' }), true);
    assert.equal(params.encodings[0].scaleResolutionDownBy, 1.5);
    assert.equal(params.encodings[0].maxFramerate, 60);
    assert.equal(params.encodings[0].maxBitrate, 5_225_000);
    call.nativeCapture = { track, token: 'test-capture' };
    await setHostEncoding(call, { ...standard, fps: 120 });
    assert.deepEqual(events.slice(-2), [['configure', 4_000_000], ['capture-rate', call.id, 'test-capture', 120]]);
    call.nativeCapture.size = { width: 1920, height: 1080 };
    call.autoResolutionCeiling = 720;
    await setHostEncoding(call, autoQuality);
    assert.equal(params.encodings[0].scaleResolutionDownBy, 1.5);
    assert.equal(params.encodings[0].maxFramerate, 60);
    await setHostEncoding(call, fine);
    assert.equal(params.encodings[0].scaleResolutionDownBy, 1);
    assert.equal(params.encodings[0].maxFramerate, 30);
  }
});

test('the controller skips a repeat only for confirmed startup limits on the initial route', () => {
  const source = fs.readFileSync(require.resolve('../app/renderer.js'), 'utf8');
  const code = source.slice(source.indexOf('function refreshControllerQuality('), source.indexOf('function requestControllerQuality('));
  for (const { startupApplied, saved = standard, restartCount = 0, sends } of [
    { startupApplied: standard, sends: 0 },
    { startupApplied: fine, sends: 1 },
    { startupApplied: standard, restartCount: 1, sends: 1 },
    { startupApplied: standard, saved: { ...standard, hdr: true }, sends: 1 }
  ]) {
    let now = 0;
    const requested = [];
    const call = { restartCount, qualityControl: { saved, startupApplied, maxCustomBitrateKbps } };
    const refresh = vm.runInNewContext(`${code}\nrefreshControllerQuality`, {
      controllerQualityReady: () => true,
      confirmedStartupQuality, controllerQualityForHost, usesAutoQuality,
      performance: { now: () => now },
      showQualityState() {},
      requestControllerQuality: (_call, quality) => { requested.push(quality); return true; }
    });
    refresh(call);
    assert.deepEqual(requested, []);
    now = 351;
    refresh(call);
    assert.deepEqual(requested, sends ? [saved] : []);
  }
});

test('the initial HDR worker gathers early and waits for the verified control route to send its offer', async () => {
  const source = fs.readFileSync(require.resolve('../app/renderer.js'), 'utf8');
  const media = source.slice(source.indexOf('async function beginHostHdrMedia('), source.indexOf('async function applyAutomaticFrameBudget('));
  const established = source.slice(source.indexOf('function reportEstablished('), source.indexOf('async function switchToRelay('));
  const call = { id: 'hdr-session', role: 'host', restartCount: 0, connectedOnce: true,
    channel: { readyState: 'open' }, permissions: ['view'], lastQuality: { ...standard, hdr: true } };
  const starts = [];
  const messages = [];
  let verified = false;
  const { beginHostHdrMedia, sendHostHdrEvent, reportEstablished } = vm.runInNewContext(
    `${media}\n${established}\n({ beginHostHdrMedia, sendHostHdrEvent, reportEstablished })`, {
      current: call,
      routeAllowed: () => verified,
      performance: { now: () => 10 },
      clearTimeout() {},
      sendData: (_call, event) => { messages.push(event); return true; },
      api: { startHdrMedia: async (event) => { starts.push(event); return true; }, established: async () => true }
    });
  const request = { request: 'abcdefghijklmnopqrstuv', maxHeight: 1440 };
  await beginHostHdrMedia(call, request);
  assert.equal(starts.length, 0);
  await beginHostHdrMedia(call, request, true);
  assert.equal(starts.length, 1);

  const offer = { type: 'hdr-media-offer', request: request.request, sdp: 'example' };
  sendHostHdrEvent(call, offer);
  reportEstablished(call);
  assert.deepEqual(messages, []);
  verified = true;
  reportEstablished(call);
  await Promise.resolve();
  assert.deepEqual(messages, [offer]);
  assert.equal(call.pendingHdrEvent, undefined);
});

test('HDR restarts after a fast display switch are coalesced, cancellable and bound to the verified route', async () => {
  const source = fs.readFileSync(require.resolve('../app/renderer.js'), 'utf8');
  const media = source.slice(source.indexOf('function stopHostHdrMedia('), source.indexOf('async function applyAutomaticFrameBudget('));
  for (const outcome of ['ready', 'cancel', 'display', 'route', 'restart']) {
    const call = { id: 'session', displayId: 'new', restartCount: 0, establishedReported: true,
      permissions: ['view'], lastQuality: { ...standard, hdr: true }, nextHdrMediaRequest: 750 };
    const starts = [];
    let now = 300;
    let timer;
    let verified = true;
    const { beginHostHdrMedia, stopHostHdrMedia } = vm.runInNewContext(
      media + '\n({beginHostHdrMedia, stopHostHdrMedia})', {
        current: call, routeAllowed: () => verified, performance: { now: () => now },
        setTimeout(fn, delay) { assert.equal(delay, 450); timer = fn; return fn; },
        clearTimeout(id) { if (timer === id) timer = undefined; },
        api: { startHdrMedia: async ({ request }) => { starts.push(request); return true; } }
      });
    const request = 'abcdefghijklmnopqrstuv';
    await beginHostHdrMedia(call, { request: 'abcdefghijklmnopqrstu0' });
    await beginHostHdrMedia(call, { request });
    assert.equal(starts.length, 0);
    assert.equal(call.pendingHdrStart.request, request);
    if (outcome === 'cancel') stopHostHdrMedia(call, false);
    if (outcome === 'display') call.displayId = 'other';
    if (outcome === 'route') verified = false;
    if (outcome === 'restart') call.restartCount++;
    now = 750;
    timer?.();
    assert.deepEqual(starts, outcome === 'ready' ? [request] : []);
    assert.equal(call.pendingHdrStart, undefined);
  }
});

test('only the current request tuple, token and boolean outcome can complete a quality request', () => {
  const requests = makeQualityRequests();
  let published;
  assert.equal(requests.begin(standard, first, true, 10, () => false), false);
  assert.equal(requests.pending(), undefined);
  assert.equal(requests.begin(standard, first, true, 20, (packet) => {
    published = packet;
    return true;
  }), true);
  assert.deepEqual(published, { type: 'quality', ...standard, request: first });
  assert.equal(requests.begin(fine, second, true, 40, () => true), false);
  assert.equal(requests.accept({ ...fine, request: first, ok: true }, 50), undefined);
  assert.equal(requests.accept({ ...standard, request: second, ok: true }, 50), undefined);
  assert.equal(requests.accept({ ...standard, request: first, ok: 'true' }, 50), undefined);
  assert.equal(requests.accept({ ...standard, request: first, ok: true }, 3020), undefined);
  const negative = requests.accept({ ...standard, request: first, ok: false }, 51);
  assert.deepEqual(negative, { quality: standard, request: first, manual: true, deadline: 3020, ok: false });
  assert.equal(requests.accept({ ...standard, request: first, ok: true }, 52), undefined);
});

test('an ambiguous legacy acknowledgement and a stale correlated acknowledgement cannot complete a retry', () => {
  const requests = makeQualityRequests();
  assert.equal(requests.begin(standard, first, true, 10, () => true), true);
  assert.equal(requests.cancel(), true);
  assert.equal(requests.cancel(), false);
  assert.equal(requests.begin(standard, second, false, 100, () => true), true);
  assert.equal(requests.accept({ ...standard, ok: true }, 101), undefined);
  assert.equal(requests.accept({ ...standard, request: first, ok: true }, 102), undefined);
  assert.equal(requests.accept({ ...standard, request: second, ok: true }, 103)?.ok, true);
  assert.equal(requests.begin(fine, first, true, 700, () => true), true);
  assert.equal(requests.accept({ ...fine, ok: true }, 701)?.ok, true);
});

test('color negotiation inspection reports truthful 4:4:4/HDR activation and SDR downgrade feedback', () => {
  const req444 = verifiedQuality({ ...fine, chroma444: true });
  const reqHdr = verifiedQuality({ ...fine, hdr: true });
  const reqBoth = verifiedQuality({ ...fine, chroma444: true, hdr: true });

  const vp9444 = inspectColorNegotiation(req444, { mimeType: 'video/VP9', sdpFmtpLine: 'profile-id=1' });
  assert.equal(vp9444.codec, 'VP9');
  assert.equal(vp9444.chroma444Active, true);
  assert.equal(vp9444.downgradeReason, undefined);
  assert.match(formatColorFeedback({ quality: req444, ...vp9444 }), /4:4:4 真彩已生效/);

  const h264Fallback = inspectColorNegotiation(reqBoth, { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=42e01f' });
  assert.equal(h264Fallback.chroma444Active, false);
  assert.equal(h264Fallback.hdrActive, false);
  assert.match(h264Fallback.downgradeReason, /4:4:4 未激活/);
  assert.match(h264Fallback.downgradeReason, /HDR 未激活/);

  const av1SdrCapture = inspectColorNegotiation(reqHdr, { mimeType: 'video/AV1', sdpFmtpLine: 'profile=2' }, { captureHdr: false });
  assert.equal(av1SdrCapture.hdrActive, false);
  assert.match(av1SdrCapture.downgradeReason, /8-bit SDR/);

  const hdrDisplayProbed = inspectColorNegotiation(reqHdr, { mimeType: 'video/AV1', sdpFmtpLine: 'profile=2' },
    { captureHdr: false, hdrDisplay: true, bitsPerColor: 10 });
  assert.equal(hdrDisplayProbed.hdrActive, false);
  assert.equal(hdrDisplayProbed.hdrDisplay, true);
  assert.equal(hdrDisplayProbed.bitsPerColor, 10);
  assert.match(hdrDisplayProbed.downgradeReason, /10-bit HDR 显示器/);

  const sdrDisplayProbed = inspectColorNegotiation(reqHdr, { mimeType: 'video/AV1', sdpFmtpLine: 'profile=2' },
    { captureHdr: false, hdrDisplay: false, bitsPerColor: 8 });
  assert.match(sdrDisplayProbed.downgradeReason, /未开启 Windows HDR/);

  const requests = makeQualityRequests();
  assert.equal(requests.begin(reqBoth, first, true, 100, () => true), true);
  const completed = requests.accept({ ...reqBoth, request: first, ok: true, ...h264Fallback }, 120);
  assert.equal(completed.ok, true);
  assert.equal(completed.codec, 'H264');
  assert.equal(completed.chroma444Active, false);
  assert.equal(completed.hdrActive, false);
  assert.match(formatColorFeedback(completed), /H264/);
});

test('automatic SDR and explicit high refresh start native media on a verified session', async () => {
  const source = fs.readFileSync(require.resolve('../app/renderer.js'), 'utf8');
  const host = source.slice(source.indexOf('async function beginHostHdrMedia('), source.indexOf('function sendHostHdrEvent('));
  const viewer = source.slice(source.indexOf('function avcHeightLimit('), source.indexOf('async function receiveNativeOffer('));
  for (const quality of [autoQuality, ...[90, 120, 144].map(fps => ({ ...autoQuality, fps }))]) {
    const current = { id: 'active', permissions: ['view'], establishedReported: true, nativeAvcSupported: true,
      lastQuality: quality.fps ? quality : undefined };
    let request, started;
    const sandbox = {
      current, autoQuality, btoa, crypto: require('node:crypto').webcrypto, performance,
      MediaStreamTrackProcessor: class {}, controllerQualityReady: () => true, routeAllowed: () => true,
      stopNativeViewer() {}, setTimeout() {},
      sendData: (_, data) => { request = data; return true; },
      api: { startHdrMedia: async options => { started = options; return true; } }
    };
    const entry = vm.runInNewContext(host + viewer + '\n({requestNativeViewer, beginHostHdrMedia})', sandbox);
    entry.requestNativeViewer(current, quality);
    assert.ok(JSON.stringify(request).length <= 96);
    await entry.beginHostHdrMedia(current, request);
    assert.equal(started.avc, true);
    assert.equal(started.quality.fps, quality.fps);
    assert.equal(started.maxHeight, quality.fps ? 1440 : 2160);
    assert.equal(hdrStreamSettings(quality, 2560, 1440, started.maxHeight).fps, quality.fps || 60);
  }
  assert.equal(hdrStreamSettings({ hdr: true, fps: 120 }, 3840, 2160, 2160).height, 2160);
  assert.equal(hdrStreamSettings({ hdr: true, fps: 144 }, 3840, 2160, 2160).height, 1440);
});
