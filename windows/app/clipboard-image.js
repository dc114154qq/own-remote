'use strict';

const maxPngBytes = 2 * 1024 ** 2;
const maxBase64Length = 4 * Math.ceil(maxPngBytes / 3);
const maxEdge = 2048;
const maxPixels = 4_000_000;
const consentIntervalMs = 3000;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const invalidChunks = new Set(['IHDR', 'acTL', 'fcTL', 'fdAT']);

function allowedSize({ width, height }) {
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 &&
    width <= maxEdge && height <= maxEdge && width * height <= maxPixels;
}

function pngHeaderSize(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 33 || bytes.length > maxPngBytes ||
      !bytes.subarray(0, 8).equals(pngSignature) || bytes.readUInt32BE(8) !== 13 ||
      bytes.toString('latin1', 12, 16) !== 'IHDR') return null;
  const size = { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  return allowedSize(size) ? size : null;
}

function completeStaticPng(bytes) {
  let hasImageData = false;
  for (let offset = 33; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    offset += length + 12;
    if (offset > bytes.length || invalidChunks.has(type)) return false;
    if (type === 'IDAT' && length) hasImageData = true;
    if (type === 'IEND') return hasImageData && length === 0 && offset === bytes.length;
  }
  return false;
}

function readPng(image) {
  if (image.isEmpty()) return null;
  const size = image.getSize(1);
  if (!allowedSize(size)) return null;
  const bytes = image.toPNG({ scaleFactor: 1 });
  const png = pngHeaderSize(bytes);
  if (!png || png.width !== size.width || png.height !== size.height || !completeStaticPng(bytes)) return null;
  return { png: bytes.toString('base64'), ...png };
}

function decodePng(png, nativeImage, onValidHeader) {
  if (typeof png !== 'string' || png.length < 44 || png.length > maxBase64Length || png.length % 4 !== 0) return null;
  const prefix = png.slice(0, 44);
  const header = Buffer.from(prefix, 'base64');
  const size = pngHeaderSize(header);
  if (!size || header.toString('base64') !== prefix) return null;
  onValidHeader();
  const bytes = Buffer.from(png, 'base64');
  if (bytes.length > maxPngBytes || !completeStaticPng(bytes) || bytes.toString('base64') !== png) return null;
  const image = nativeImage.createFromBuffer(bytes);
  if (image.isEmpty()) return null;
  const decodedSize = image.getSize(1);
  return decodedSize.width === size.width && decodedSize.height === size.height ? { image, ...size } : null;
}

function createClipboardImages({ clipboard, nativeImage, authorizedSession, suspendInput, confirmSend, confirmReceive }) {
  let pending;
  const nextReceiveAt = new WeakMap();
  const nextSendAt = new WeakMap();

  async function withConsent(session, purpose, approve, commit) {
    if (pending) return null;
    const request = { session, purpose, abort: new AbortController() };
    const signal = request.abort.signal;
    const current = () => pending === request && !signal.aborted && authorizedSession(session.id) === session;
    pending = request;
    try {
      if (!await suspendInput(signal) || !current()) return null;
      if (!await approve(signal) || !current()) return null;
      return commit();
    } finally {
      if (pending === request) pending = undefined;
    }
  }

  return {
    async read(id) {
      const session = authorizedSession(id);
      if (!session) return null;
      const readLocal = () => readPng(clipboard.readImage());
      try {
        if (session.role === 'host') {
          if (pending || (nextSendAt.get(session) ?? -Infinity) > performance.now()) return null;
          nextSendAt.set(session, performance.now() + consentIntervalMs);
          return await withConsent(session, 'send', confirmSend, readLocal);
        }
        return readLocal();
      } catch {
        return null;
      }
    },

    async write(id, png) {
      const session = authorizedSession(id);
      if (!session || pending || (nextReceiveAt.get(session) ?? -Infinity) > performance.now()) return false;
      try {
        const decoded = decodePng(png, nativeImage, () => nextReceiveAt.set(session, performance.now() + consentIntervalMs));
        if (!decoded) return false;
        const result = await withConsent(session, 'receive', (signal) => confirmReceive(decoded, signal), () => {
          clipboard.writeImage(decoded.image);
          return true;
        });
        return result === true;
      } catch {
        return false;
      }
    },

    cancel(id, purpose) {
      if (!pending || pending.session.id !== id || pending.abort.signal.aborted ||
          (purpose !== undefined && purpose !== pending.purpose)) return false;
      pending.abort.abort();
      return true;
    },

    prompting() {
      return Boolean(pending);
    }
  };
}

module.exports = { createClipboardImages };
