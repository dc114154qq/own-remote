'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const { tuneVideoSdp, shouldDisableH265ForGpu } = require('../app/sdp-tuning');

test('prefers H.264 with paired RTX and sets start bitrate without touching fingerprints', () => {
  const sdp = [
    'v=0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=fingerprint:sha-256 01:23:45',
    'a=rtpmap:111 opus/48000/2',
    'm=video 9 UDP/TLS/RTP/SAVPF 96 97 102 103 98',
    'a=fingerprint:sha-256 01:23:45',
    'a=rtpmap:96 VP8/90000',
    'a=rtpmap:97 rtx/90000',
    'a=fmtp:97 apt=96',
    'a=rtpmap:102 H264/90000',
    'a=fmtp:102 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
    'a=rtpmap:103 rtx/90000',
    'a=fmtp:103 apt=102',
    'a=rtpmap:98 VP9/90000',
    ''
  ].join('\r\n');

  const tuned = tuneVideoSdp(sdp, 4000);
  assert.match(tuned, /^m=video 9 UDP\/TLS\/RTP\/SAVPF 102 103 96 97 98$/m);
  assert.match(tuned, /a=fmtp:102 .*x-google-start-bitrate=4000;x-google-min-bitrate=500/);
  assert.match(tuned, /a=rtpmap:96 VP8\/90000\r\na=fmtp:96 x-google-start-bitrate=4000;x-google-min-bitrate=500/);
  assert.match(tuned, /a=fingerprint:sha-256 01:23:45/);
});

test('disables H.265/HEVC cleanly on legacy GPU compatibility matches without breaking fallback codecs', () => {
  assert.equal(shouldDisableH265ForGpu('ANGLE (NVIDIA, NVIDIA GeForce GTX 970 Direct3D11)'), true);
  assert.equal(shouldDisableH265ForGpu('NVIDIA Quadro P2000'), true);
  assert.equal(shouldDisableH265ForGpu('NVIDIA GeForce GT 730'), true);
  assert.equal(shouldDisableH265ForGpu('NVIDIA GeForce GT 640M'), true);
  assert.equal(shouldDisableH265ForGpu('NVIDIAQuadro'), true);
  assert.equal(shouldDisableH265ForGpu('NVIDIA GeForce RTX 4070'), false);
  assert.equal(shouldDisableH265ForGpu('AMD Radeon RX 7800 XT'), false);

  const sdp = [
    'v=0',
    'm=video 9 UDP/TLS/RTP/SAVPF 104 105 102 103',
    'a=fingerprint:sha-256 aa:bb:cc',
    'a=rtpmap:104 H265/90000',
    'a=fmtp:104 profile-id=2',
    'a=rtpmap:105 rtx/90000',
    'a=fmtp:105 apt=104',
    'a=rtpmap:102 H264/90000',
    'a=fmtp:102 packetization-mode=1;profile-level-id=42e01f',
    'a=rtpmap:103 rtx/90000',
    'a=fmtp:103 apt=102',
    ''
  ].join('\r\n');

  const filtered = tuneVideoSdp(sdp, 4000, { hdr: true, disableH265: true });
  assert.match(filtered, /^m=video 9 UDP\/TLS\/RTP\/SAVPF 102 103$/m);
  assert.doesNotMatch(filtered, /H265|a=rtpmap:104|a=fmtp:105/);
  assert.match(filtered, /a=fingerprint:sha-256 aa:bb:cc/);
});

test('high-load video uses mutually offered profiles and remembers measured software fallbacks', () => {
  const source = fs.readFileSync(require.resolve('../app/renderer.js'), 'utf8');
  const functions = source.slice(source.indexOf('const h264EncodingResults ='), source.indexOf('async function setHostEncoding('));
  const { preferredEncoderProfiles, recordEncoderResult } = vm.runInNewContext(
    functions + '\n({preferredEncoderProfiles, recordEncoderResult})', { api: { observeEncoder: async () => {} } });
  const quality = { height: 1440, fps: 60 };
  const sdp = ['m=video 9 UDP/TLS/RTP/SAVPF 96 97 98',
    ...['42e0', '4d00', '6400'].flatMap((id, i) => ['a=rtpmap:' + (96+i) + ' H264/90000',
      'a=fmtp:' + (96+i) + ' packetization-mode=1;profile-level-id=' + id + '1f'])].join('\r\n');
  const order = q => tuneVideoSdp(sdp, 4000, { preferredProfiles: preferredEncoderProfiles(q) }).split('\r')[0];
  assert.match(order(quality), /98 97 96$/);
  assert.match(order({ height: 1080, fps: 60 }), /96 97 98$/);
  assert.match(order({ ...quality, hdr: true }), /96 97 98$/);
  for (const profile of ['6400', '4d00']) {
    recordEncoderResult(new Map([['video', { mimeType: 'video/H264', sdpFmtpLine: 'profile-level-id=' + profile + '1f' }]]),
      { codecId: 'video', framesEncoded: 10, powerEfficientEncoder: false });
    assert.match(order(quality), profile === '6400' ? /97 96 98$/ : /96 97 98$/);
  }
});

test('the packaged compatibility rule applies to Windows receiving video only', () => {
  const source = fs.readFileSync(require.resolve('../app/renderer.js'), 'utf8');
  const start = source.indexOf('function preferHardwareVideoCodecs(');
  const end = source.indexOf('async function setHostEncoding(', start);
  const codecs = [{ mimeType: 'video/H265' }, { mimeType: 'video/H264' }];
  const getCapabilities = () => ({ codecs });
  const select = vm.runInNewContext(`${source.slice(start, end)}\npreferHardwareVideoCodecs`, {
    disableControllerH265: true,
    RTCRtpReceiver: { getCapabilities }, RTCRtpSender: { getCapabilities }
  });
  const applied = [];
  const transceiver = { setCodecPreferences: (preferred) => applied.push(Array.from(preferred, ({ mimeType }) => mimeType)) };
  select(transceiver, 'recv');
  select(transceiver, 'send');
  assert.deepEqual(applied, [['video/H264'], ['video/H264', 'video/H265']]);
});

test('GPU preferences survive restart but expire on driver, GPU or runtime changes', t => {
  const { encoderCache } = require('../app/encoder-cache');
  const directory = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'encoder-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const adapter = { active: true, vendorId: 1, deviceId: 2, driverVersion: 'test-driver' };
  const open = (device = adapter, runtime = '1') => encoderCache(directory, [device], runtime);
  open().record('6400', false);
  open().record('invalid', true);
  assert.deepEqual(fs.readdirSync(directory), []);
  open().record('4d00', true);
  assert.equal(open().preferred(), '4d00');
  assert.equal(open({ ...adapter, deviceId: 3 }).preferred(), undefined);
  assert.equal(open({ ...adapter, driverVersion: 'other' }).preferred(), undefined);
  assert.equal(open(adapter, '2').preferred(), undefined);
  open().record('4d00', false);
  assert.equal(open().preferred(), undefined);
});
