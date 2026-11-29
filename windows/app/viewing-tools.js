'use strict';

(() => {
  const get = (id) => document.getElementById(id);
  const session = get('session');
  const viewport = get('primary-viewport');
  const video = get('preview');
  const canvas = get('viewing-ink');
  const context = canvas.getContext('2d');
  const tools = get('viewing-tools');
  const draw = get('viewing-draw');
  const clear = get('viewing-clear');
  const status = get('viewing-ink-status');
  let displayId, sessionId;
  let enabled = false;
  let drawing = false;
  let zoom = 1;
  let x = 0, y = 0;
  let stroke = [];
  let pointer;

  function fitScale() {
    return video.videoWidth && video.videoHeight
      ? Math.min(viewport.clientWidth / video.videoWidth, viewport.clientHeight / video.videoHeight) : 1;
  }

  function paint() {
    if (!enabled || !viewport.clientWidth || !viewport.clientHeight) return;
    const width = viewport.clientWidth, height = viewport.clientHeight;
    const fit = fitScale();
    const pictureWidth = video.videoWidth * fit * zoom, pictureHeight = video.videoHeight * fit * zoom;
    const limitX = Math.max(0, (pictureWidth - width) / 2), limitY = Math.max(0, (pictureHeight - height) / 2);
    x = Math.max(-limitX, Math.min(limitX, x));
    y = Math.max(-limitY, Math.min(limitY, y));
    video.style.setProperty('--viewer-transform', `translate(${x}px, ${y}px) scale(${zoom})`);
    const density = Math.min(2, window.devicePixelRatio || 1);
    const bufferWidth = Math.round(width * density), bufferHeight = Math.round(height * density);
    if (canvas.width !== bufferWidth || canvas.height !== bufferHeight) {
      canvas.width = bufferWidth;
      canvas.height = bufferHeight;
    }
    context.setTransform(density, 0, 0, density, 0, 0);
    context.clearRect(0, 0, width, height);
    if (!stroke.length) return;
    const left = (width - pictureWidth) / 2 + x, top = (height - pictureHeight) / 2 + y;
    context.beginPath();
    context.lineJoin = 'round';
    context.lineCap = 'round';
    context.strokeStyle = '#ffba42';
    context.lineWidth = 4;
    const [first, ...rest] = stroke;
    context.moveTo(left + first[0] * pictureWidth, top + first[1] * pictureHeight);
    for (const [px, py] of rest.length ? rest : [[first[0] + .0001, first[1]]]) {
      context.lineTo(left + px * pictureWidth, top + py * pictureHeight);
    }
    context.stroke();
  }

  function clearStroke() {
    stroke = [];
    clear.hidden = true;
    paint();
    if (drawing) publishStroke();
  }

  function setDrawing(active) {
    if (drawing === active) return;
    if (pointer && canvas.hasPointerCapture(pointer.id)) canvas.releasePointerCapture(pointer.id);
    pointer = undefined;
    drawing = active;
    canvas.classList.toggle('drawing', active);
    draw.setAttribute('aria-pressed', String(active));
    draw.textContent = active ? '退出批注' : '批注';
    status.hidden = !active;
    status.textContent = '本机可见';
    session.dispatchEvent(new CustomEvent('view-ink-tool', { detail: { active } }));
    if (!active) clearStroke();
  }

  function publishStroke() {
    session.dispatchEvent(new CustomEvent('view-ink-points', { detail: { points: stroke } }));
  }

  function setZoom(value) {
    const actual = 1 / (fitScale() || 1);
    zoom = Math.max(Math.min(1, actual), Math.min(Math.max(6, actual), value));
    if (value === 1) x = y = 0;
    paint();
  }

  function addPoint(event) {
    const rect = viewport.getBoundingClientRect();
    const scale = fitScale() * zoom;
    const width = video.videoWidth * scale, height = video.videoHeight * scale;
    if (!width || !height) return;
    const px = (event.clientX - rect.left - (rect.width - width) / 2 - x) / width;
    const py = (event.clientY - rect.top - (rect.height - height) / 2 - y) / height;
    if (px < 0 || px > 1 || py < 0 || py > 1) return;
    const last = stroke.at(-1);
    if (last && last[0] === px && last[1] === py) return;
    if (stroke.length >= 2048) stroke = stroke.filter((_, index) => index % 2 === 0);
    stroke.push([px, py]);
    clear.hidden = false;
  }

  session.addEventListener('view-only-change', ({ detail }) => {
    if (detail?.role === 'host') return;
    if (!detail || (enabled === detail.enabled && displayId === detail.displayId && sessionId === detail.sessionId)) return;
    ({ enabled, displayId, sessionId } = detail);
    canvas.hidden = tools.hidden = !enabled;
    setDrawing(false);
    clearStroke();
    if (!enabled) canvas.width = canvas.height = 0;
    zoom = 1;
    x = y = 0;
    video.style.removeProperty('--viewer-transform');
    paint();
  });
  session.addEventListener('view-ink-reset', () => setDrawing(false));
  session.addEventListener('view-ink-status', ({ detail }) => {
    status.textContent = detail.shared ? '被控端可见' : '本机可见';
  });
  new ResizeObserver(paint).observe(viewport);
  video.addEventListener('resize', paint);
  get('viewing-fit').addEventListener('click', () => setZoom(1));
  get('viewing-actual-size').addEventListener('click', () => setZoom(1 / (fitScale() || 1)));
  get('viewing-zoom-out').addEventListener('click', () => setZoom(zoom / 1.25));
  get('viewing-zoom-in').addEventListener('click', () => setZoom(zoom * 1.25));
  draw.addEventListener('click', () => setDrawing(!drawing));
  clear.addEventListener('click', clearStroke);
  canvas.addEventListener('wheel', (event) => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    setZoom(zoom * (event.deltaY < 0 ? 1.25 : .8));
  }, { passive: false });
  canvas.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || pointer) return;
    canvas.setPointerCapture(event.pointerId);
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
    if (drawing) {
      clear.hidden = true;
      stroke = [];
      addPoint(event);
      paint();
      publishStroke();
    }
  });
  canvas.addEventListener('pointermove', (event) => {
    if (pointer?.id !== event.pointerId) return;
    if (drawing) {
      addPoint(event);
      publishStroke();
    } else {
      x += event.clientX - pointer.x;
      y += event.clientY - pointer.y;
    }
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    paint();
  });
  canvas.addEventListener('pointerup', (event) => {
    if (!drawing || pointer?.id !== event.pointerId) return;
    addPoint(event);
    paint();
    publishStroke();
  });
  canvas.addEventListener('lostpointercapture', (event) => {
    if (pointer?.id === event.pointerId) pointer = undefined;
  });
})();
