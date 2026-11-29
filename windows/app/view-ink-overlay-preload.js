'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('viewInkOverlay', {
  onDraw: (draw) => ipcRenderer.on('view-ink:draw', (_event, points) => draw(points))
});
