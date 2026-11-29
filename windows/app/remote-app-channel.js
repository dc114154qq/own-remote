'use strict';

const remoteAppId = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const remoteAppLabel = /^[^\p{Cc}\p{Cf}\p{Cs}]{1,64}$/u;

function readRemoteApps(rows) {
  if (!Array.isArray(rows) || rows.length > 16) return null;
  const seen = new Set();
  const apps = [];
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || !remoteAppId.test(row.id) || seen.has(row.id) ||
        typeof row.label !== 'string' || row.label.length > 64 || !remoteAppLabel.test(row.label) || !row.label.trim()) return null;
    seen.add(row.id);
    apps.push({ id: row.id, label: row.label });
  }
  return apps;
}

function makeRemoteApps({ role, route, generation, canLaunch, send, setHostRoute, readHostApps, launchHostApp, changed, status }) {
  let verified = false;
  let currentGeneration = -1;
  let sequence = 0;
  let apps;
  let pending;
  let destroyed = false;
  let requestCount = 0;
  let lastRequest = -Infinity;
  let lastAdvertisement = -Infinity;
  let advertiseSequence = 0;
  let lastLaunch = -Infinity;
  let lastLaunchPacket = -Infinity;
  let hostLaunching = false;
  const seenRequests = new Set();

  function endPending(message) {
    if (!pending) return;
    clearTimeout(pending.timer);
    pending = undefined;
    changed();
    if (message) status(message);
  }

  async function advertise() {
    if (!verified || !route()) return;
    const revision = ++advertiseSequence;
    const list = await readHostApps().catch(() => null);
    if (!destroyed && verified && route() && advertiseSequence === revision) {
      const safeList = readRemoteApps(list);
      if (safeList) send({ type: 'remote-apps', version: 1, apps: safeList });
    }
  }

  function refresh(forceOff = false) {
    if (destroyed) return;
    const next = !forceOff && route();
    const epoch = generation();
    if (verified !== next || (verified && currentGeneration !== epoch)) {
      verified = next;
      currentGeneration = epoch;
      apps = undefined;
      requestCount = 0;
      lastRequest = -Infinity;
      endPending('直连中断，无法确认应用启动结果。');
      changed();
      if (role === 'host') {
        const revision = ++sequence;
        advertiseSequence++;
        void setHostRoute(next, revision, epoch).then((accepted) => {
          if (accepted && next && revision === sequence) return advertise();
        }).catch(() => {});
      }
    }
    if (role === 'controller' && verified && !apps && requestCount < 5 && performance.now() - lastRequest >= 1200) {
      lastRequest = performance.now();
      if (send({ type: 'remote-apps-request', version: 1 })) requestCount++;
    }
  }

  async function receive(event, size) {
    if (destroyed || !verified || !route() || size > 8192) return;
    if (role === 'host' && event.type === 'remote-apps-request' && event.version === 1 && size <= 80) {
      const now = performance.now();
      if (now - lastAdvertisement >= 700) {
        lastAdvertisement = now;
        await advertise();
      }
    } else if (role === 'host' && event.type === 'remote-app-launch' && size <= 140 &&
        typeof event.app === 'string' && remoteAppId.test(event.app) &&
        typeof event.request === 'string' && remoteAppId.test(event.request)) {
      const now = performance.now();
      if (now - lastLaunchPacket < 250 || seenRequests.has(event.request) || seenRequests.size >= 4096) return;
      lastLaunchPacket = now;
      seenRequests.add(event.request);
      const epoch = currentGeneration;
      const routeSequence = sequence;
      let ok = false;
      if (!hostLaunching && now - lastLaunch >= 2000) {
        hostLaunching = true;
        lastLaunch = now;
        try { ok = await launchHostApp(event.app) === true; }
        catch { /* Do not forward host process or filesystem details. */ }
        finally { hostLaunching = false; }
      }
      if (verified && currentGeneration === epoch && sequence === routeSequence && route()) {
        send({ type: 'remote-app-result', app: event.app, request: event.request, ok });
      }
    } else if (role === 'controller' && event.type === 'remote-apps' && event.version === 1) {
      const list = readRemoteApps(event.apps);
      if (!list) return;
      apps = list;
      changed();
    } else if (role === 'controller' && event.type === 'remote-app-result' && size <= 160 && pending &&
        event.app === pending.app && event.request === pending.request && typeof event.ok === 'boolean') {
      endPending(event.ok ? '被控端已启动应用。' : '被控端未能启动该应用。');
    }
  }

  return {
    refresh, receive, advertise,
    list: () => verified && canLaunch() ? apps || [] : [],
    busy: () => Boolean(pending),
    launch(app) {
      if (destroyed || !verified || !route() || !canLaunch() || pending || !apps?.some(({ id }) => id === app)) return false;
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      const request = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
      if (!send({ type: 'remote-app-launch', app, request })) return false;
      pending = { app, request, timer: setTimeout(() => endPending('未收到被控端的启动结果。'), 15_000) };
      changed();
      return true;
    },
    close() { refresh(true); destroyed = true; }
  };
}

if (typeof module !== 'undefined') module.exports = { makeRemoteApps, readRemoteApps };
