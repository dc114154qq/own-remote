'use strict';

const box = document.getElementById('drop-box');
const status = document.getElementById('drop-status');
document.getElementById('close-drop').addEventListener('click', () => window.hostDrop.close());
window.addEventListener('dragover', (event) => {
  if (!event.isTrusted || !event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
  box.classList.add('active');
});
window.addEventListener('dragleave', () => box.classList.remove('active'));
window.addEventListener('drop', () => box.classList.remove('active'));
window.hostDrop.onStatus((text) => { status.textContent = text; });
