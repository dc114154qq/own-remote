'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('clientLock', Object.freeze({
  request: (value) => ipcRenderer.invoke('remote:client-lock', value)
}));
