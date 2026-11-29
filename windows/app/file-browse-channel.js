'use strict';

const browseToken = /^[a-f0-9]{32}$/;
const browseFilters = new Set(['all', 'photos', 'videos']);
const browsePageSize = 60;
const browseMaxOffset = 10_000;
const browseWireBytes = 32 * 1024;
const browseMaxRequests = 2048;
const browseNameValid = typeof module === 'undefined' ? validFolderComponent : require('./folder-manifest').validFolderComponent;
const browsePreviewExtension = /\.(?:jpe?g|png|webp|gif|bmp|mp4|m4v|webm|mov|mkv|3gp)$/i;

function validPreviewEntry(entry) {
  return entry?.kind === 'file' && isBrowseToken(entry.id) && browseNameValid(entry.name) &&
    browsePreviewExtension.test(entry.name) && Number.isSafeInteger(entry.size) && entry.size > 0 && entry.size <= 4 * 1024 ** 3;
}

function isBrowseToken(value) {
  return typeof value === 'string' && browseToken.test(value);
}

function newBrowseToken() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function validBrowseOffset(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= browseMaxOffset;
}

function readBrowsePage(packet, offset) {
  if (packet?.ok !== true || !Array.isArray(packet.entries) || packet.entries.length > browsePageSize ||
      (packet.nextOffset !== null && (!validBrowseOffset(packet.nextOffset) ||
        packet.nextOffset <= offset || packet.nextOffset > offset + browsePageSize))) return null;
  const entries = [];
  const ids = new Set();
  for (const entry of packet.entries) {
    if (!entry || !isBrowseToken(entry.id) || ids.has(entry.id) || !browseNameValid(entry.name) ||
        !['directory', 'file'].includes(entry.kind)) return null;
    const item = { id: entry.id, name: entry.name, kind: entry.kind };
    if (entry.kind === 'file') {
      if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > 4 * 1024 ** 3) return null;
      item.size = entry.size;
    }
    ids.add(entry.id);
    entries.push(item);
  }
  return { entries, nextOffset: packet.nextOffset };
}

function makeFileBrowse({ role, ready, configured, send, list, offer, changed, token = newBrowseToken }) {
  let epoch;
  let advertised = false;
  let lastHello = -Infinity;
  let helloAttempts = 0;
  let peerAnswered = false;
  let pending;
  let running;
  let lastHostRequest = -Infinity;
  const seen = new Set();
  const acceptedOffers = new Set();
  let available = false;
  let previewSupported = false;

  function resolvePending(value) {
    if (!pending) return;
    const previous = pending;
    pending = undefined;
    clearTimeout(previous.timer);
    previous.resolve(value);
  }

  function invalidate() {
    epoch = undefined;
    previewSupported = false;
    seen.clear();
    resolvePending(null);
  }

  function updateAvailability() {
    const enabled = role === 'controller' && Boolean(epoch) && ready();
    if (enabled === available) return;
    available = enabled;
    changed?.(enabled);
  }

  function sendState() {
    if (send({ type: 'browse-state', v: 1, enabled: Boolean(epoch), epoch, preview: epoch ? true : undefined })) {
      advertised = Boolean(epoch);
    }
  }

  function refresh(force = false) {
    if (!ready()) {
      invalidate();
      helloAttempts = 0;
      peerAnswered = false;
      if (role === 'host' && advertised) sendState();
      updateAvailability();
      return;
    }
    if (role === 'host') {
      if (!configured()) {
        invalidate();
        if (advertised || force) sendState();
        return;
      }
      if (force) invalidate();
      if (!epoch) {
        epoch = token();
        advertised = false;
      }
      if (!advertised || force) sendState();
    } else {
      const now = performance.now();
      if (!peerAnswered && helloAttempts < 6 && now - lastHello >= 1500 && send({ type: 'browse-hello', v: 1 })) {
        lastHello = now;
        helloAttempts++;
      }
      updateAvailability();
    }
  }

  function sendRequest(type, fields, expected) {
    if (!available || !ready() || pending) return Promise.resolve(null);
    return new Promise((resolve) => {
      const request = token();
      const state = { type, request, offset: fields.offset, expected, resolve };
      pending = state;
      state.timer = setTimeout(() => { if (pending === state) resolvePending(null); }, type === 'browse-list' ? 10_000 : 60_000);
      if (!send({ type, v: 1, epoch, request, ...fields })) resolvePending(null);
    });
  }

  async function receive(packet, byteLength) {
    const { type, request, v, epoch: peerEpoch } = packet;
    if (v !== 1 || byteLength > browseWireBytes) return;
    if (role === 'controller') {
      if (type === 'browse-state' && byteLength <= 180 && typeof packet.enabled === 'boolean') {
        if (!packet.enabled) {
          peerAnswered = true;
          invalidate();
        }
        else if (ready() && isBrowseToken(peerEpoch) && peerEpoch !== epoch) {
          peerAnswered = true;
          invalidate();
          updateAvailability();
          epoch = peerEpoch;
          previewSupported = packet.preview === true;
        }
        updateAvailability();
        return;
      }
      if (!ready() || !epoch || peerEpoch !== epoch || !pending || request !== pending.request) return;
      if (type === 'browse-list-result' && pending.type === 'browse-list') resolvePending(readBrowsePage(packet, pending.offset));
      if (type === 'browse-download-result' && pending.type === 'browse-download' && packet.ok === false) resolvePending(null);
      if (type === 'browse-preview-result' && pending.type === 'browse-preview' && packet.ok === false) resolvePending(null);
      return;
    }
    if (type === 'browse-hello' && byteLength <= 128) {
      const now = performance.now();
      if (now - lastHello >= 500) {
        lastHello = now;
        refresh();
        if (advertised || !configured()) sendState();
      }
      return;
    }
    if (!ready() || !epoch || peerEpoch !== epoch || byteLength > 360 || !isBrowseToken(request) ||
        !['browse-list', 'browse-download', 'browse-preview'].includes(type) || seen.has(request) || seen.size >= browseMaxRequests) return;
    const now = performance.now();
    const denied = { type: type + '-result', v: 1, epoch, request, ok: false };
    if (running || now - lastHostRequest < 80) {
      send(denied);
      return;
    }
    lastHostRequest = now;
    seen.add(request);
    const scope = epoch;
    const stillAllowed = () => scope === epoch && ready() && configured();
    const response = denied;
    running = scope;
    try {
      if (type === 'browse-list') {
        const { folder, filter, offset } = packet;
        if ((folder === '' || isBrowseToken(folder)) && browseFilters.has(filter) && validBrowseOffset(offset)) {
          const page = await list(folder, filter, offset);
          const validated = readBrowsePage({ ...page, ok: true }, offset);
          if (validated) Object.assign(response, validated, { ok: true });
        }
        if (stillAllowed()) send(response);
      } else {
        const context = { browseRequest: request, browseEpoch: scope };
        if (type === 'browse-preview') context.browsePurpose = 'preview';
        if ((!isBrowseToken(packet.entry) || !await offer(packet.entry, context, stillAllowed)) && stillAllowed()) send(response);
      }
    } catch {
      if (stillAllowed()) send({ type: response.type, v: 1, epoch: scope, request, ok: false });
    } finally {
      if (running === scope) running = undefined;
    }
  }

  return {
    available: () => available && ready(),
    canPreview: (entry) => available && ready() && previewSupported && validPreviewEntry(entry),
    allowsEpoch: (value) => available && epoch === value && ready(),
    refresh,
    close() {
      invalidate();
      acceptedOffers.clear();
      updateAvailability();
    },
    receive,
    list(folder, filter, offset) {
      if ((folder !== '' && !isBrowseToken(folder)) || !browseFilters.has(filter) || !validBrowseOffset(offset)) return Promise.resolve(null);
      return sendRequest('browse-list', { folder, filter, offset });
    },
    async download(entry) {
      if (!entry || !isBrowseToken(entry.id) || entry.kind !== 'file' || !browseNameValid(entry.name) ||
          !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > 4 * 1024 ** 3) return false;
      return await sendRequest('browse-download', { entry: entry.id }, { name: entry.name, size: entry.size }) === true;
    },
    async preview(entry) {
      if (!previewSupported || !validPreviewEntry(entry)) return false;
      return await sendRequest('browse-preview', { entry: entry.id }, { ...entry, purpose: 'preview' }) === true;
    },
    cancel: () => resolvePending(null),
    acceptsOffer(packet) {
      if (role !== 'controller' || !ready() || !epoch || packet.browseEpoch !== epoch ||
          !['browse-download', 'browse-preview'].includes(pending?.type) || packet.browseRequest !== pending.request ||
          packet.browsePurpose !== pending.expected?.purpose ||
          packet.name !== pending.expected?.name || packet.size !== pending.expected?.size ||
          acceptedOffers.has(packet.id) || acceptedOffers.size >= browseMaxRequests) return false;
      acceptedOffers.add(packet.id);
      resolvePending(true);
      return true;
    }
  };
}

if (typeof module !== 'undefined') module.exports = { makeFileBrowse, readBrowsePage };
