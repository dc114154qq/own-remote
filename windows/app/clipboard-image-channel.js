'use strict';

function makeImageClipboard({ channel, allowed, read, write, cancelPrompt, onChange, onStatus }) {
  const maxLength = 2_796_204;
  const chunkLength = 32_768;
  const imageId = /^[A-Za-z0-9_-]{22}$/;
  const imageData = /^[A-Za-z0-9+/]+={0,2}$/;
  let peerReady = false;
  let incoming;
  let outgoing;
  let lastOfferAt = -Infinity;
  let lastHelloAt = -Infinity;

  function connected() {
    return channel.readyState === 'open' && allowed();
  }

  function send(packet) {
    if (!connected()) return false;
    try { channel.send(JSON.stringify(packet)); return true; }
    catch { return false; }
  }

  function update() {
    onChange(connected() && peerReady, Boolean(outgoing));
  }

  function reset() {
    peerReady = false;
    lastHelloAt = -Infinity;
    clearTimeout(incoming?.timeout);
    clearTimeout(outgoing?.timeout);
    if (incoming?.writing) void cancelPrompt('receive').catch(() => {});
    if (outgoing && !outgoing.id) void cancelPrompt('send').catch(() => {});
    incoming = undefined;
    outgoing = undefined;
    update();
  }

  function refresh() {
    if (!connected()) {
      reset();
      return;
    }
    const now = performance.now();
    if (!peerReady && now - lastHelloAt >= 1000) {
      lastHelloAt = now;
      send({ type: 'image-hello', version: 1 });
    }
    update();
  }

  function finishOutgoing(state, message) {
    if (outgoing !== state) return;
    clearTimeout(state.timeout);
    outgoing = undefined;
    update();
    onStatus(message);
  }

  function finishIncoming(state, ok, tellPeer = true) {
    if (incoming !== state) return;
    clearTimeout(state.timeout);
    if (!ok && state.writing) void cancelPrompt('receive').catch(() => {});
    incoming = undefined;
    if (tellPeer) send({ type: 'image-result', id: state.id, ok });
    if (ok) onStatus('图片已写入本机剪贴板。');
  }

  async function sendChunks(state) {
    for (let offset = 0; offset < state.png.length;) {
      if (outgoing !== state || !connected()) return;
      if (channel.bufferedAmount > 128 * 1024) {
        await new Promise((resolve) => setTimeout(resolve, 30));
        continue;
      }
      const data = state.png.slice(offset, offset + chunkLength);
      if (!send({ type: 'image-chunk', id: state.id, offset, data })) {
        finishOutgoing(state, '图片发送中断。');
        return;
      }
      offset += data.length;
      if (offset === state.png.length) state.sentAll = true;
      else await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  channel.onopen = refresh;
  channel.onclose = refresh;
  channel.onmessage = ({ data }) => {
    if (!connected() || typeof data !== 'string' || data.length > chunkLength + 160) return;
    let packet;
    try { packet = JSON.parse(data); } catch { return; }
    if (!packet) return;
    if (packet.type === 'image-hello' && packet.version === 1 &&
        (packet.ack === undefined || packet.ack === true)) {
      if (packet.ack === undefined) send({ type: 'image-hello', version: 1, ack: true });
      peerReady = true;
      update();
      return;
    }
    if (!peerReady || typeof packet.id !== 'string' || !imageId.test(packet.id)) return;
    switch (packet.type) {
      case 'image-offer': {
        if (incoming || !Number.isInteger(packet.length) || packet.length < 4 || packet.length > maxLength || packet.length % 4) {
          if (incoming?.id !== packet.id) send({ type: 'image-result', id: packet.id, ok: false });
          return;
        }
        const now = performance.now();
        if (now - lastOfferAt < 750) {
          send({ type: 'image-result', id: packet.id, ok: false });
          return;
        }
        lastOfferAt = now;
        const state = { id: packet.id, length: packet.length, offset: 0, chunks: [] };
        incoming = state;
        state.timeout = setTimeout(() => finishIncoming(state, false), 20_000);
        if (!send({ type: 'image-ready', id: packet.id })) finishIncoming(state, false, false);
        break;
      }
      case 'image-ready':
        if (outgoing?.id === packet.id && !outgoing.started) {
          outgoing.started = true;
          void sendChunks(outgoing);
        }
        break;
      case 'image-chunk': {
        const state = incoming;
        if (state?.id !== packet.id || state.writing) return;
        const length = typeof packet.data === 'string' ? packet.data.length : 0;
        const remaining = state.length - state.offset;
        if (packet.offset !== state.offset || length !== Math.min(chunkLength, remaining) || !imageData.test(packet.data) ||
            (length < remaining && packet.data.includes('='))) {
          finishIncoming(state, false);
          return;
        }
        state.chunks.push(packet.data);
        state.offset += length;
        if (state.offset === state.length) {
          state.writing = true;
          clearTimeout(state.timeout);
          state.timeout = setTimeout(() => finishIncoming(state, false), 40_000);
          const png = state.chunks.join('');
          state.chunks = undefined;
          void write(png).then((ok) => finishIncoming(state, ok === true), () => finishIncoming(state, false));
        }
        break;
      }
      case 'image-result':
      case 'image-cancel':
        if (outgoing?.id === packet.id) {
          if (packet.type === 'image-cancel' || packet.ok === false) finishOutgoing(outgoing, '对端未接收图片。');
          else if (packet.ok === true && outgoing.sentAll) finishOutgoing(outgoing, '对端已复制图片。');
        }
        if (packet.type === 'image-cancel' && incoming?.id === packet.id) finishIncoming(incoming, false, false);
    }
  };

  return {
    refresh,
    reset,
    async sendFromClipboard() {
      if (!connected() || !peerReady || outgoing) return;
      const state = {};
      outgoing = state;
      update();
      try {
        const image = await read();
        if (outgoing !== state || !connected()) return;
        if (!image?.png) {
          finishOutgoing(state, '图片未发送。请确认已允许读取，且剪贴板里有符合大小限制的图片。');
          return;
        }
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        state.id = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
        state.png = image.png;
        if (!send({ type: 'image-offer', id: state.id, length: state.png.length })) {
          finishOutgoing(state, '图片通道尚未就绪。');
          return;
        }
        state.timeout = setTimeout(() => {
          send({ type: 'image-cancel', id: state.id });
          finishOutgoing(state, '等待对端接收图片超时。');
        }, 60_000);
        onStatus(`已发送图片请求（${image.width}×${image.height}），等待对端确认。`);
      } catch {
        finishOutgoing(state, '读取本机剪贴板图片失败。');
      }
    }
  };
}
