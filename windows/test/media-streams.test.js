'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { acceptsSeparateAudio, hasSeparateAudio, receivesAudio, validateAudioMode, matchesAudioOffer, confirmedSeparateAudio } = require('../app/media-streams');

const video = 'm=video 9 UDP/TLS/RTP/SAVPF 96';
const audio = 'm=audio 9 UDP/TLS/RTP/SAVPF 111';
const data = 'm=application 9 UDP/DTLS/SCTP webrtc-datachannel';
const describe = (...lines) => ['v=0', ...lines, ''].join('\r\n');

test('allows separate audio only for Boolean opt-in with receiving audio and video', () => {
  const offer = describe(video, 'a=recvonly', audio, 'a=recvonly', data);
  assert.equal(acceptsSeparateAudio(offer, false, true), true);
  assert.equal(acceptsSeparateAudio(describe('a=recvonly', video, audio, data), false, true), true);
  assert.equal(acceptsSeparateAudio(describe(video, data), false, undefined), true);
  assert.equal(acceptsSeparateAudio(describe(data), true, false), true);
  for (const invalid of ['true', 'false', null, 1, {}]) {
    assert.equal(acceptsSeparateAudio(offer, false, invalid), false);
  }
  assert.equal(acceptsSeparateAudio(offer, true, true), false);
  for (const invalid of [describe(video, data), describe(video, audio, 'a=sendonly', data),
    describe(video, audio, 'a=inactive', data), describe(video, audio.replace(' 9 ', ' 0 '), data),
    describe(video, audio, audio, data)]) {
    assert.equal(acceptsSeparateAudio(invalid, false, true), false);
  }
});

test('recognizes a truthful separate-audio answer using the sending tracks stream IDs', () => {
  const answer = describe(video, 'a=sendonly', 'a=msid:picture video-track',
    audio, 'a=sendonly', 'a=msid:sound audio-track', data);
  assert.equal(hasSeparateAudio(answer), true);
  assert.equal(hasSeparateAudio(answer.replaceAll('\r\n', '\n')), true);
  assert.equal(hasSeparateAudio(answer.replace('msid:sound', 'msid:picture')), false);
  assert.equal(hasSeparateAudio(answer.replace('msid:sound', 'msid:-')), false);
  assert.equal(hasSeparateAudio(answer.replace('a=msid:sound', 'a=ssrc:123 msid:sound')), false);
  assert.equal(hasSeparateAudio(answer.replace('a=sendonly\r\na=msid:sound', 'a=inactive\r\na=msid:sound')), false);
  assert.equal(hasSeparateAudio(answer.replace('a=msid:sound audio-track', 'a=msid:sound audio-track\r\na=msid:second audio-track')), false);
});

test('fixed primary video supports a second BUNDLE video leg without changing audio binding', () => {
  const offer = describe('a=group:BUNDLE 0 1 2', video, 'a=mid:0', 'a=recvonly',
    audio, 'a=mid:1', 'a=recvonly', video, 'a=mid:2', 'a=recvonly');
  assert.equal(acceptsSeparateAudio(offer, false, true), true);
  assert.equal(acceptsSeparateAudio(offer.replace('a=mid:0\r\na=recvonly', 'a=mid:0\r\na=inactive'), false, true), false);
  const answer = describe(video, 'a=mid:0', 'a=sendonly', 'a=msid:picture video-track',
    audio, 'a=mid:1', 'a=sendonly', 'a=msid:sound audio-track',
    video, 'a=mid:2', 'a=sendonly', 'a=msid:sound secondary-track');
  assert.equal(hasSeparateAudio(answer), true);
  assert.equal(hasSeparateAudio(answer.replace('msid:picture', 'msid:sound')), false);
});

test('five-screen BUNDLE offer and answer (1 primary + 4 preview video tracks) preserve audio separation', () => {
  const offer = describe('a=group:BUNDLE 0 1 2 3 4 5',
    video, 'a=mid:0', 'a=recvonly',
    audio, 'a=mid:1', 'a=recvonly',
    video, 'a=mid:2', 'a=recvonly',
    video, 'a=mid:3', 'a=recvonly',
    video, 'a=mid:4', 'a=recvonly',
    video, 'a=mid:5', 'a=recvonly');
  assert.equal(acceptsSeparateAudio(offer, false, true), true);
  const answer = describe('a=group:BUNDLE 0 1 2 3 4 5',
    video, 'a=mid:0', 'a=sendonly', 'a=msid:primary video-0',
    audio, 'a=mid:1', 'a=sendonly', 'a=msid:sound audio-0',
    video, 'a=mid:2', 'a=sendonly', 'a=msid:preview-1 video-1',
    video, 'a=mid:3', 'a=sendonly', 'a=msid:preview-2 video-2',
    video, 'a=mid:4', 'a=sendonly', 'a=msid:preview-3 video-3',
    video, 'a=mid:5', 'a=sendonly', 'a=msid:preview-4 video-4');
  assert.equal(hasSeparateAudio(answer), true);
  assert.equal(confirmedSeparateAudio(answer, 'separate', true), true);
});

test('audio settings require matching offer media and an honest requested signed echo', () => {
  const withAudio = describe(video, 'a=recvonly', audio, 'a=recvonly', data);
  const silent = describe(video, 'a=recvonly', data);
  assert.equal(validateAudioMode('synchronized'), 'synchronized');
  assert.throws(() => validateAudioMode('SILENT'), /声音模式无效/);
  assert.equal(matchesAudioOffer(withAudio, 'synchronized'), true);
  assert.equal(matchesAudioOffer(withAudio, 'separate'), true);
  assert.equal(matchesAudioOffer(withAudio, 'silent'), false);
  assert.equal(matchesAudioOffer(silent, 'synchronized'), false);
  assert.equal(matchesAudioOffer(silent, 'separate'), false);
  assert.equal(matchesAudioOffer(silent, 'silent'), true);
  assert.equal(receivesAudio(withAudio.replace(`${audio}\r\na=recvonly`, `${audio}\r\na=inactive`)), false);

  const answer = describe(video, 'a=sendonly', 'a=msid:picture video', audio, 'a=sendonly', 'a=msid:sound audio', data);
  assert.equal(confirmedSeparateAudio(answer, 'separate', true), true);
  assert.equal(confirmedSeparateAudio(answer, 'separate', false), false);
  assert.equal(confirmedSeparateAudio(answer, 'separate', undefined), false);
  assert.equal(confirmedSeparateAudio(silent, 'silent', undefined), false);
  assert.equal(confirmedSeparateAudio(describe(data), undefined, undefined), false);
  for (const [description, mode, flag] of [[answer, 'synchronized', true], [answer, 'silent', undefined],
    [answer, 'separate', 'true'], [answer.replace('msid:sound', 'msid:picture'), 'separate', true],
    [describe(data), undefined, true]]) {
    assert.throws(() => confirmedSeparateAudio(description, mode, flag));
  }
});
