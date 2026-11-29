'use strict';

const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const scheme = 'uu-preview';
const previewUri = /^uu-preview:\/\/media\/([0-9a-f]{32})$/;
const mediaTypes = new Map([
  ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png'], ['.webp', 'image/webp'],
  ['.gif', 'image/gif'], ['.bmp', 'image/bmp'], ['.mp4', 'video/mp4'], ['.m4v', 'video/mp4'],
  ['.webm', 'video/webm'], ['.mov', 'video/quicktime'], ['.mkv', 'video/x-matroska'], ['.3gp', 'video/3gpp']
]);

function previewMime(name) {
  return typeof name === 'string' ? mediaTypes.get(path.extname(name).toLowerCase()) : undefined;
}

async function openPreviewFile(directory) {
  const filename = path.join(directory, `uu-preview-${randomBytes(16).toString('hex')}.part`);
  const handle = await fs.open(filename, 'wx+', 0o600);
  try {
    // The open descriptor remains usable, and the object disappears even if the process stops unexpectedly.
    await fs.unlink(filename);
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    await fs.unlink(filename).catch(() => {});
    throw error;
  }
}

function jpegSize(bytes) {
  for (let offset = 2; offset + 8 < bytes.length;) {
    if (bytes[offset++] !== 0xff) return null;
    const marker = bytes[offset++];
    if (marker === 0xff) { offset--; continue; }
    if (marker === 0xda || marker === 0xd9) return null;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return null;
    if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
      return length >= 8 ? [bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3)] : null;
    }
    offset += length;
  }
  return null;
}

function webpSize(bytes) {
  if (bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP') return null;
  const format = bytes.toString('ascii', 12, 16);
  if (format === 'VP8X') return [1 + bytes.readUIntLE(24, 3), 1 + bytes.readUIntLE(27, 3)];
  if (format === 'VP8L' && bytes[20] === 0x2f) {
    const sizes = bytes.readUInt32LE(21);
    return [1 + (sizes & 0x3fff), 1 + ((sizes >>> 14) & 0x3fff)];
  }
  if (format === 'VP8 ' && bytes.subarray(23, 26).equals(Buffer.from([0x9d, 0x01, 0x2a]))) {
    return [bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff];
  }
  return null;
}

function imageSize(bytes, mime) {
  if (bytes.length < 30) return null;
  if (mime === 'image/png' && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
      bytes.toString('ascii', 12, 16) === 'IHDR') return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
  if (mime === 'image/jpeg' && bytes.readUInt16BE(0) === 0xffd8) return jpegSize(bytes);
  if (mime === 'image/gif' && ['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) {
    return [bytes.readUInt16LE(6), bytes.readUInt16LE(8)];
  }
  if (mime === 'image/bmp' && bytes.toString('ascii', 0, 2) === 'BM') {
    const dibSize = bytes.readUInt32LE(14);
    if (dibSize === 12) return [bytes.readUInt16LE(18), bytes.readUInt16LE(20)];
    if (dibSize >= 40) return [bytes.readInt32LE(18), Math.abs(bytes.readInt32LE(22))];
  }
  return mime === 'image/webp' ? webpSize(bytes) : null;
}

async function verifyPreviewFile(handle, size, mime) {
  const bytes = Buffer.alloc(Math.min(size, mime.startsWith('image/') ? 1024 * 1024 : 64));
  const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
  if (bytesRead !== bytes.length || bytes.length < 8) return false;
  if (mime.startsWith('image/')) {
    const dimensions = imageSize(bytes, mime);
    return dimensions && dimensions.every((value) => value > 0 && value <= 16_384) &&
      dimensions[0] * dimensions[1] <= 64_000_000;
  }
  if (mime === 'video/webm' || mime === 'video/x-matroska') return bytes.readUInt32BE(0) === 0x1a45dfa3;
  return ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].includes(bytes.toString('ascii', 4, 8));
}

function readRange(value, size) {
  if (value === null) return { start: 0, end: size - 1, partial: false };
  const match = /^bytes=(\d{0,16})-(\d{0,16})$/.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  const first = match[1] && Number(match[1]);
  const last = match[2] && Number(match[2]);
  if ((match[1] && !Number.isSafeInteger(first)) || (match[2] && !Number.isSafeInteger(last))) return null;
  const start = match[1] ? first : Math.max(0, size - last);
  const end = match[1] && match[2] ? Math.min(last, size - 1) : size - 1;
  return start <= end ? { start, end, partial: true } : null;
}

function createPreviewMedia(isAllowed) {
  let current;

  function close(session, id) {
    if (!current || current.session !== session || (id !== undefined && current.id !== id)) return;
    const state = current;
    current = undefined;
    void state.handle.close().catch(() => {});
  }

  function publish({ session, id, handle, size, mime }) {
    if (current || !isAllowed(session)) return null;
    const token = randomBytes(16).toString('hex');
    current = { session, id, handle, size, mime, token };
    return { url: `${scheme}://media/${token}`, mime };
  }

  function serve(request) {
    const state = current;
    const readable = () => state && state === current && isAllowed(state.session);
    if (!readable() || previewUri.exec(request.url)?.[1] !== state.token ||
        !['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 404 });
    const { size } = state;
    const range = readRange(request.headers.get('range'), size);
    if (!range) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
    const headers = {
      'Content-Type': state.mime, 'Content-Length': String(range.end - range.start + 1),
      'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'
    };
    if (range.partial) headers['Content-Range'] = `bytes ${range.start}-${range.end}/${size}`;
    let position = range.start;
    const body = request.method === 'HEAD' ? null : new ReadableStream({
      async pull(controller) {
        try {
          if (!readable() || request.signal.aborted) throw Error('预览已关闭。');
          const buffer = Buffer.alloc(Math.min(64 * 1024, range.end - position + 1));
          const { bytesRead } = await state.handle.read(buffer, 0, buffer.length, position);
          if (!readable() || bytesRead !== buffer.length) throw Error('预览读取中断。');
          position += bytesRead;
          controller.enqueue(buffer);
          if (position > range.end) controller.close();
        } catch (error) {
          controller.error(error);
        }
      }
    });
    return new Response(body, { status: range.partial ? 206 : 200, headers });
  }

  return { close, publish, serve };
}

module.exports = { scheme, previewMime, openPreviewFile, verifyPreviewFile, createPreviewMedia };
