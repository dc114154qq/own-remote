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
