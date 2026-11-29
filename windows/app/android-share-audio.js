'use strict';

function adoptAndroidShareAudio(call, channel, { allowed, muted }) {
  if (call.androidShareAudio || call.role !== 'controller' || call.fileOnly || channel.ordered ||
      channel.maxRetransmits !== 0 || channel.maxPacketLifeTime !== null || channel.protocol !== '') {
    channel.close();
    return;
  }
  let context;
  let gain;
  let sequence;
  let nextTime = 0;
  const sources = new Set();
  const stop = () => {
    for (const source of sources) {
      source.stop();
      source.disconnect();
    }
    sources.clear();
    nextTime = 0;
  };
  const close = () => {
    stop();
    if (context) void context.close().catch(() => {});
    context = undefined;
    gain = undefined;
  };
  const refresh = () => {
    if (gain) gain.gain.value = muted() || !allowed() ? 0 : 1;
    if (!allowed() || muted()) stop();
    else if (context?.state === 'suspended') void context.resume().catch(() => {});
  };
  call.androidShareAudio = { refresh, close };
  channel.binaryType = 'arraybuffer';
  channel.onmessage = ({ data }) => {
    if (!allowed() || muted() || !(data instanceof ArrayBuffer) || data.byteLength !== 964) return;
    const input = new DataView(data);
    const packet = input.getUint32(0, true);
    const advance = (packet - sequence) >>> 0;
    if (sequence !== undefined && (advance === 0 || advance >= 0x80000000)) return;
    sequence = packet;
    if (!context) {
      context = new AudioContext({ latencyHint: 'interactive' });
      gain = context.createGain();
      gain.connect(context.destination);
      void context.resume().catch(() => {});
    }
    if (context.state !== 'running') return;
    const now = context.currentTime;
    if (nextTime > now + 0.10) return;
    const buffer = context.createBuffer(1, 480, 24000);
    const pcm = buffer.getChannelData(0);
    for (let index = 0; index < pcm.length; index++) pcm[index] = input.getInt16(4 + index * 2, true) / 32768;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(gain);
    sources.add(source);
    source.onended = () => { sources.delete(source); source.disconnect(); };
    const start = Math.max(nextTime, now + 0.015);
    source.start(start);
    nextTime = start + 0.02;
  };
  channel.onclose = () => {
    close();
    if (call.androidShareAudio?.close === close) call.androidShareAudio = undefined;
  };
}
