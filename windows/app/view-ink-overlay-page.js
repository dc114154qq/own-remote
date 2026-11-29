'use strict';

const canvas = document.querySelector('canvas');
const context = canvas.getContext('2d');
const grid = 4095;
let points = [];

function paint() {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const density = Math.min(window.devicePixelRatio || 1, 2);
  const pixelWidth = Math.round(width * density);
  const pixelHeight = Math.round(height * density);
  if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
    canvas.width = pixelWidth;
    canvas.height = pixelHeight;
  }
  context.setTransform(density, 0, 0, density, 0, 0);
  context.clearRect(0, 0, width, height);
  if (!points.length) return;
  context.beginPath();
  context.lineJoin = 'round';
  context.lineCap = 'round';
  context.strokeStyle = '#ffba42';
  context.lineWidth = 4;
  const [first, ...rest] = points;
  const x = first[0] * width / grid;
  const y = first[1] * height / grid;
  context.moveTo(x, y);
  if (!rest.length) context.lineTo(x + .01, y);
  for (const [px, py] of rest) context.lineTo(px * width / grid, py * height / grid);
  context.stroke();
}

window.viewInkOverlay.onDraw((updated) => {
  points = updated;
  paint();
});
window.addEventListener('resize', paint);
