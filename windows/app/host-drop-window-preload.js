'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const maxDroppedFiles = 32;

window.addEventListener('drop', (event) => {
  if (!event.isTrusted || !event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  const files = event.dataTransfer.files;
  const filenames = [];
  for (let i = 0; i < Math.min(files.length, maxDroppedFiles); i++) {
    const filename = webUtils.getPathForFile(files[i]);
    if (filename) filenames.push(filename);
  }
  if (filenames.length) ipcRenderer.invoke('remote:host-drop-enqueue', filenames).catch(() => {});
}, true);

contextBridge.exposeInMainWorld('hostDrop', Object.freeze({
  close: () => ipcRenderer.invoke('remote:host-drop-window', false),
  onStatus: (cb) => ipcRenderer.on('host-drop:status', (_e, text) => cb(text))
}));
