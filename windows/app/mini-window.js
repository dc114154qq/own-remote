'use strict';

const miniMinimum = [360, 200];

function keepInWorkArea(bounds, area) {
  const width = Math.min(bounds.width, area.width);
  const height = Math.min(bounds.height, area.height);
  return { x: Math.max(area.x, Math.min(bounds.x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(bounds.y, area.y + area.height - height)), width, height };
}

function miniBounds(workArea) {
  const width = Math.min(520, workArea.width);
  const height = Math.min(330, workArea.height);
  return { x: workArea.x + Math.max(0, workArea.width - width - 20),
    y: workArea.y + Math.max(0, workArea.height - height - 20), width, height };
}

function validMiniOpacity(value) {
  return Number.isInteger(value) && value >= 10 && value <= 100;
}

function enterMiniWindow(win, workArea, opacity) {
  if (win.isFullScreen() || !validMiniOpacity(opacity) || workArea.width < miniMinimum[0] || workArea.height < miniMinimum[1]) return null;
  const saved = { bounds: win.getNormalBounds(), maximized: win.isMaximized(), minimum: win.getMinimumSize(),
    topmost: win.isAlwaysOnTop(), opacity: win.getOpacity(), maximizable: win.isMaximizable() };
  try {
    if (saved.maximized) win.unmaximize();
    win.setMaximizable(false);
    win.setMinimumSize(...miniMinimum);
    win.setBounds(miniBounds(workArea));
    win.setOpacity(opacity / 100);
    win.setAlwaysOnTop(true);
    return saved;
  } catch (error) {
    restoreMiniWindow(win, saved);
    throw error;
  }
}

function restoreMiniWindow(win, saved, area) {
  win.setOpacity(saved.opacity);
  win.setAlwaysOnTop(saved.topmost);
  win.setMinimumSize(...saved.minimum);
  win.setBounds(area ? keepInWorkArea(saved.bounds, area) : saved.bounds);
  win.setMaximizable(saved.maximizable);
  if (saved.maximized) win.maximize();
}

module.exports = { miniBounds, validMiniOpacity, enterMiniWindow, restoreMiniWindow };
