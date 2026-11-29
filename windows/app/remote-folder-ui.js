'use strict';

const remotePreviewUrlPattern = /^uu-preview:\/\/media\/[a-f0-9]{32}$/;
const remotePreviewFormats = new Map([
  ['image/jpeg', ['jpg', 'jpeg']], ['image/png', ['png']], ['image/webp', ['webp']],
  ['image/gif', ['gif']], ['image/bmp', ['bmp']], ['video/mp4', ['mp4', 'm4v']],
  ['video/webm', ['webm']], ['video/quicktime', ['mov']], ['video/x-matroska', ['mkv']], ['video/3gpp', ['3gp']]
]);

function remotePreviewSource(entry, result) {
  if (!result || typeof result.url !== 'string' || !remotePreviewUrlPattern.test(result.url)) return null;
  const extension = /\.([a-z0-9]+)$/i.exec(entry.name)?.[1].toLowerCase();
  return remotePreviewFormats.get(result.mime)?.includes(extension) ? { url: result.url, mime: result.mime } : null;
}

function createRemoteFolderBrowser({ list, download, cancel, releaseInput, accepted, canPreview, preview, cancelPreview }) {
  const get = (id) => document.getElementById(id);
  const dialog = get('remote-folder-dialog');
  const path = get('remote-folder-path');
  const filter = get('remote-folder-filter');
  const entries = get('remote-folder-entries');
  const status = get('remote-folder-status');
  const up = get('remote-folder-up');
  const refresh = get('remote-folder-refresh');
  const more = get('remote-folder-more');
  const fileList = get('remote-folder-list');
  const previewPanel = get('remote-folder-preview');
  const previewName = get('remote-folder-preview-name');
  const previewStatus = get('remote-folder-preview-status');
  const previewProgress = get('remote-folder-preview-progress');
  const previewBack = get('remote-folder-preview-back');
  const previewImage = get('remote-folder-preview-image');
  const previewVideo = get('remote-folder-preview-video');
  let state;

  function updateControls(current) {
    const busy = Boolean(current.listing || current.downloading || current.preview);
    up.disabled = busy || current.path.length === 1;
    refresh.disabled = filter.disabled = busy;
    more.disabled = busy;
    more.hidden = current.nextOffset === null;
    for (const button of entries.querySelectorAll('button')) button.disabled = busy;
    entries.setAttribute('aria-busy', String(Boolean(current.listing)));
  }

  function clearPreview(current, returnFocus = false) {
    const active = current.preview;
    if (!active) return;
    current.preview = undefined;
    active.listeners.abort();
    previewImage.alt = '';
    previewImage.removeAttribute('src');
    previewImage.hidden = true;
    previewVideo.pause();
    if (previewVideo.hasAttribute('src')) {
      previewVideo.removeAttribute('src');
      previewVideo.load();
    }
    previewVideo.hidden = true;
    previewPanel.hidden = previewProgress.hidden = true;
    previewProgress.removeAttribute('value');
    previewName.textContent = previewStatus.textContent = '';
    fileList.hidden = false;
    cancelPreview?.(current.call);
    updateControls(current);
    if (returnFocus && state === current && dialog.open) active.button.focus();
  }

  function clear() {
    if (state) {
      clearPreview(state);
      cancel(state.call);
    }
    state = undefined;
    entries.replaceChildren();
    path.textContent = status.textContent = '';
    if (dialog.open) dialog.close();
  }

  function sizeLabel(size) {
    if (size < 1024) return size + ' B';
    if (size < 1024 ** 2) return (size / 1024).toFixed(1) + ' KB';
    return (size / 1024 ** 2).toFixed(1) + ' MB';
  }

  async function showPreview(current, entry, button) {
    if (state !== current || current.listing || current.downloading || current.preview || !canPreview?.(current.call, entry)) return;
    const active = { button, listeners: new AbortController() };
    current.preview = active;
    const currentPreview = () => state === current && current.preview === active;
    fileList.hidden = true;
    previewPanel.hidden = previewProgress.hidden = false;
    previewProgress.removeAttribute('value');
    previewName.textContent = entry.name;
    previewStatus.textContent = '正在读取预览…';
    updateControls(current);
    previewBack.focus();

    function progress(offset, size) {
      if (!currentPreview() || !Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 ||
          size !== entry.size || offset > size || size <= 0 || offset < (active.offset ?? 0)) return;
      active.offset = offset;
      previewProgress.max = size;
      previewProgress.value = offset;
      previewStatus.textContent = offset < size ? `正在读取预览 · ${Math.floor(offset * 100 / size)}%` : '正在校验预览…';
    }

    let result;
    try {
      result = remotePreviewSource(entry, await preview(current.call, entry, progress));
    } catch {
      result = null;
    }
    if (!currentPreview()) return;
    previewProgress.hidden = true;
    if (!result) {
      previewStatus.textContent = '无法预览此文件，可返回列表下载。';
      return;
    }
    const isImage = result.mime.startsWith('image/');
    const media = isImage ? previewImage : previewVideo;
    const options = { once: true, signal: active.listeners.signal };
    media.addEventListener(isImage ? 'load' : 'loadedmetadata', () => {
      if (!currentPreview()) return;
      media.hidden = false;
      previewStatus.textContent = '';
    }, options);
    media.addEventListener('error', () => {
      if (!currentPreview()) return;
      media.hidden = true;
      if (!isImage) previewVideo.pause();
      media.removeAttribute('src');
      previewStatus.textContent = '此文件无法预览，可返回列表下载。';
      cancelPreview?.(current.call);
    }, options);
    if (isImage) previewImage.alt = entry.name;
    previewStatus.textContent = '正在打开预览…';
    media.src = result.url;
  }

  function createRow(current, entry) {
    const row = document.createElement('li');
    row.className = 'remote-folder-entry';
    row.dataset.kind = entry.kind;
    row.dataset.entryId = entry.id;
    const name = document.createElement('span');
    name.className = 'remote-folder-entry-name';
    name.textContent = entry.name;
    const details = document.createElement('small');
    details.className = 'muted';
    const isDirectory = entry.kind === 'directory';
    details.textContent = isDirectory ? '文件夹' : sizeLabel(entry.size);
    const action = document.createElement('button');
    action.type = 'button';
    action.textContent = isDirectory ? '打开' : '下载';
    action.setAttribute('aria-label', action.textContent + ' ' + entry.name);
    action.addEventListener('click', async () => {
      if (state !== current || current.listing || current.downloading || current.preview) return;
      if (isDirectory) {
        current.path.push(entry);
        await load(current);
        return;
      }
      current.downloading = true;
      status.textContent = '正在请求下载…';
      updateControls(current);
      const readyToSave = await download(current.call, entry).catch(() => false);
      if (state !== current) return;
      if (readyToSave) {
        clear();
        accepted(current.call);
        return;
      }
      current.downloading = false;
      status.textContent = '无法下载，请刷新列表后重试。';
      updateControls(current);
    });
    const actions = document.createElement('div');
    actions.className = 'controls remote-folder-entry-actions';
    if (!isDirectory && preview && canPreview?.(current.call, entry)) {
      const previewButton = document.createElement('button');
      previewButton.type = 'button';
      previewButton.dataset.action = 'preview';
      previewButton.textContent = '预览';
      previewButton.setAttribute('aria-label', '预览 ' + entry.name);
      previewButton.addEventListener('click', () => { void showPreview(current, entry, previewButton); });
      actions.append(previewButton);
    }
    actions.append(action);
    row.append(name, details, actions);
    return row;
  }

  async function load(current, offset = 0) {
    if (state !== current || current.listing || current.downloading || current.preview) return;
    const active = current.path.at(-1);
    const selectedFilter = filter.value;
    if (!offset) {
      current.seen.clear();
      current.nextOffset = null;
      entries.replaceChildren();
      path.textContent = current.path.map(({ name }) => name).join(' / ');
      path.title = path.textContent;
    }
    current.listing = true;
    status.textContent = '正在读取文件列表…';
    updateControls(current);
    const result = await list(current.call, active.id, selectedFilter, offset).catch(() => null);
    if (state !== current) return;
    current.listing = false;
    if (!result) {
      status.textContent = '无法读取该目录，请刷新或返回上级。';
      updateControls(current);
      return;
    }
    for (const entry of result.entries) {
      if (current.seen.has(entry.id)) continue;
      current.seen.add(entry.id);
      entries.append(createRow(current, entry));
    }
    current.nextOffset = result.nextOffset;
    status.textContent = current.seen.size ? `已显示 ${current.seen.size} 项` : '此目录没有匹配的文件或文件夹。';
    updateControls(current);
    if (!offset) (entries.querySelector('button') || refresh).focus();
  }

  get('remote-folder-close').addEventListener('click', clear);
  previewBack.addEventListener('click', () => { if (state) clearPreview(state, true); });
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    if (state?.preview) clearPreview(state, true);
    else clear();
  });
  dialog.addEventListener('close', () => {
    if (!dialog.open && state) clear();
  });
  up.addEventListener('click', () => {
    if (!state || state.path.length <= 1 || state.listing || state.downloading) return;
    state.path.pop();
    void load(state);
  });
  refresh.addEventListener('click', () => { if (state) void load(state); });
  filter.addEventListener('change', () => { if (state) void load(state); });
  more.addEventListener('click', () => {
    if (state?.nextOffset > 0) void load(state, state.nextOffset);
  });

  return {
    open(call) {
      if (dialog.open) return;
      releaseInput();
      filter.value = 'all';
      state = { call, path: [{ id: '', name: '共享目录' }], nextOffset: null, seen: new Set() };
      dialog.showModal();
      void load(state);
    },
    close(call) {
      if (state?.call === call) clear();
    }
  };
}

if (typeof module !== 'undefined') module.exports = { createRemoteFolderBrowser, remotePreviewSource };
