'use strict';

const folderLimits = Object.freeze({ entries: 512, depth: 12, path: 220, file: 4 * 1024 ** 3, total: 16 * 1024 ** 3, wire: 128 * 1024 });
const folderEdgeSpace = /^[\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]|[\u0020\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]$/;
const folderReservedName = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³]|CONIN\$|CONOUT\$)$/i;

function validFolderComponent(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 128 && name.isWellFormed() &&
    name.normalize('NFC') === name && !/[<>:"/\\|?*\u0000-\u001f\u007f]/.test(name) &&
    !folderEdgeSpace.test(name) && !name.endsWith('.') && !folderReservedName.test(name.split('.', 1)[0].replace(/ +$/, ''));
}

function validateFolderManifest(value) {
  if (!value || typeof value.id !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(value.id) ||
      !validFolderComponent(value.name) || !Array.isArray(value.entries) || value.entries.length > folderLimits.entries) return null;
  const manifest = { id: value.id, name: value.name, entries: [] };
  const occupied = new Set();
  const directories = new Set(['']);
  let total = 0;
  for (const entry of value.entries) {
    if (!entry || (entry.type !== 'dir' && entry.type !== 'file') || !Array.isArray(entry.parts) ||
        !entry.parts.length || entry.parts.length > folderLimits.depth || !Array.from(entry.parts).every(validFolderComponent)) return null;
    const relative = entry.parts.join('/');
    if (value.name.length + 1 + relative.length > folderLimits.path ||
        !directories.has(entry.parts.slice(0, -1).join('/'))) return null;
    const key = relative.toUpperCase();
    if (occupied.has(key)) return null;
    occupied.add(key);
    const verified = { type: entry.type, parts: entry.parts.slice() };
    if (entry.type === 'dir') directories.add(relative);
    else {
      if (!Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > folderLimits.file ||
          typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) return null;
      total += entry.size;
      if (total > folderLimits.total) return null;
      verified.size = entry.size;
      verified.sha256 = entry.sha256;
    }
    manifest.entries.push(verified);
  }
  const wireBytes = new TextEncoder().encode(JSON.stringify({ type: 'folder-offer', ...manifest }));
  return wireBytes.length <= folderLimits.wire ? manifest : null;
}

if (typeof module !== 'undefined') module.exports = { folderLimits, validFolderComponent, validateFolderManifest };
