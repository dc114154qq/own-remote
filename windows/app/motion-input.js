'use strict';

const MOTION_COUNTER_MAX = 2 ** 31 - 1;
const TRACKPAD_HISTORY_MAX = 16;
const motionBarriers = new Set(['move', 'button', 'relmove', 'trackmove', 'relbutton', 'wheel', 'touch', 'release']);

function nextMotionEpoch(value, previous, resyncAllowed) {
  return Number.isInteger(value) && value > previous && value <= MOTION_COUNTER_MAX &&
    (value === previous + 1 || resyncAllowed);
}

function isMotionBarrier(type) {
  return motionBarriers.has(type);
}

function isTrackpadDelta(delta) {
  return Array.isArray(delta) && delta.length === 2 && delta.every((value) => Number.isInteger(value) && Math.abs(value) <= 2000) &&
    delta.some((value) => value !== 0);
}

function isMotionChannel(channel) {
  return channel.label === 'motion' && channel.ordered === false && channel.maxRetransmits === 0 &&
    channel.maxPacketLifeTime === null && channel.protocol === '';
}

function isMotionControl(channel) {
  return channel?.readyState === 'open' && channel.ordered === true && channel.maxRetransmits === null &&
    channel.maxPacketLifeTime === null;
}

function createMotionInput() {
  let epoch = 0;
  let sequence = 0;
  let active = false;
  let hoverResyncAllowed = false;
  let trackpadEpoch = 0;
  let trackpadSequence = 0;
  let trackpadActive = false;
  let trackpadResyncAllowed = false;
  let completedTrackpadCommit;
  const pressed = new Set();

  return {
    suspend(release = false) {
      active = false;
      trackpadActive = false;
      if (release) {
        pressed.clear();
        hoverResyncAllowed = true;
        trackpadResyncAllowed = true;
      }
    },
    suspendHover() {
      active = false;
    },
    skipHoverFence(value) {
      if (nextMotionEpoch(value, epoch, hoverResyncAllowed)) {
        epoch = value;
        active = false;
      }
    },
    fence(value) {
      if (trackpadActive || !nextMotionEpoch(value, epoch, hoverResyncAllowed)) return false;
      epoch = value;
      sequence = 0;
      active = true;
      hoverResyncAllowed = false;
      trackpadActive = false;
      return true;
    },
    reliable(event) {
      if (!isMotionBarrier(event.type)) return;
      active = false;
      trackpadActive = false;
      if ((event.type === 'button' || event.type === 'relbutton') && [0, 1, 2].includes(event.button)) {
        if (event.down === true) pressed.add(event.button);
        if (event.down === false) pressed.delete(event.button);
      } else if (event.type === 'release') {
        pressed.clear();
        hoverResyncAllowed = true;
        trackpadResyncAllowed = true;
      }
    },
    move(event) {
      if (!active || pressed.size || event?.epoch !== epoch || !Number.isInteger(event.seq) ||
          event.seq <= sequence || event.seq > MOTION_COUNTER_MAX ||
          !Number.isFinite(event.x) || !Number.isFinite(event.y) ||
          event.x < 0 || event.x > 1 || event.y < 0 || event.y > 1) return undefined;
      sequence = event.seq;
      return { type: 'move', x: event.x, y: event.y };
    },
    skipTrackpadBegin(value) {
      if (nextMotionEpoch(value, trackpadEpoch, trackpadResyncAllowed)) {
        trackpadEpoch = value;
        trackpadActive = false;
        completedTrackpadCommit = undefined;
      }
    },
    canResumeTrackpad(value) {
      return nextMotionEpoch(value, trackpadEpoch, trackpadResyncAllowed);
    },
    beginTrackpad(value) {
      if (trackpadActive || pressed.size || !nextMotionEpoch(value, trackpadEpoch, trackpadResyncAllowed)) return false;
      active = false;
      trackpadEpoch = value;
      trackpadSequence = 0;
      trackpadActive = true;
      trackpadResyncAllowed = false;
      completedTrackpadCommit = undefined;
      return true;
    },
    trackpadRange(packet, commit) {
      if (!trackpadActive || pressed.size || packet?.epoch !== trackpadEpoch) return undefined;
      const { first, moves } = packet;
      if (!Number.isInteger(first) || first < 1 || first > MOTION_COUNTER_MAX || !Array.isArray(moves) ||
          moves.length > TRACKPAD_HISTORY_MAX || !moves.every(isTrackpadDelta)) return undefined;
      const next = trackpadSequence + 1;
      if (!moves.length && (!commit || first !== next)) return undefined;
      const last = first + moves.length - 1;
      if (first > next || last > MOTION_COUNTER_MAX || (commit && last < trackpadSequence)) return undefined;
      const range = { epoch: trackpadEpoch, seq: Math.max(last, trackpadSequence), moves: moves.slice(next - first) };
      if (commit) range.commit = { first, moves };
      return range;
    },
    trackpadCommitState(packet) {
      const value = packet?.epoch;
      if (value === trackpadEpoch && !trackpadActive && completedTrackpadCommit?.first === packet.first &&
          JSON.stringify(completedTrackpadCommit.moves) === JSON.stringify(packet.moves)) return 'duplicate';
      if (Number.isInteger(value) && value > 0 && (value < trackpadEpoch || value === trackpadEpoch && !trackpadActive)) return 'stale';
    },
    admitTrackpad({ epoch: value, seq, commit }) {
      if (!trackpadActive || value !== trackpadEpoch || seq < trackpadSequence) return false;
      trackpadSequence = seq;
      if (commit) {
        trackpadActive = false;
        completedTrackpadCommit = commit;
      }
      return true;
    },
  };
}

const pointerInterval = 10;
const pointerBufferLimit = 2048;
const motionFenceTimeout = 500;
const relativeDeltaLimit = 2000;

function createPointerMotion({ canSend, send, motionChannel, release, now = () => performance.now(),
  schedule = setTimeout, cancel = clearTimeout }) {
  let pending;
  let timer;
  let lastSent = -Infinity;
  let epoch = 0;
  let sequence = 0;
  let fenceAt;
  let fenceReady = false;
  let retryMotionAt;

  function clearFence() {
    fenceAt = undefined;
    fenceReady = false;
  }

  function clearTimer() {
    if (timer !== undefined) cancel(timer);
    timer = undefined;
  }

  function clear() {
    clearTimer();
    clearFence();
    pending = undefined;
  }

  function later(delay) {
    timer = schedule(drain, delay);
  }

  function sendRelative(force) {
    const clamp = (delta) => Math.max(-relativeDeltaLimit, Math.min(relativeDeltaLimit, delta));
    const dx = clamp(pending.dx);
    const dy = clamp(pending.dy);
    if (!dx && !dy) {
      pending = undefined;
      return true;
    }
    if (!send({ type: 'relmove', dx, dy }, force)) return false;
    pending.dx -= dx;
    pending.dy -= dy;
    if (!pending.dx && !pending.dy) pending = undefined;
    return true;
  }

  function drain() {
    clearTimer();
    if (!pending) return;
    if (!canSend()) return clear();
    const at = now();
    const wait = lastSent + pointerInterval - at;
    if (wait > 0) return later(wait);
    if (pending.type === 'relmove') {
      if (sendRelative(false)) lastSent = at;
      if (pending) later(pointerInterval);
      return;
    }
    const { x, y, hover } = pending;
    // If setup failed, retry on the next gesture after a pause. Keep sending ordered
    // motion continuously in the meantime so repeated fence timeouts cannot stall it.
    const tryMotion = retryMotionAt === undefined || at >= retryMotionAt && at - lastSent >= 100;
    const channel = hover && tryMotion && epoch < MOTION_COUNTER_MAX ? motionChannel() : undefined;
    if (channel?.readyState === 'open') {
      retryMotionAt = undefined;
      if (fenceReady && sequence < MOTION_COUNTER_MAX) {
        if (channel.bufferedAmount > pointerBufferLimit) return later(pointerInterval);
        try {
          channel.send(JSON.stringify({ epoch, seq: ++sequence, x, y }));
          pending = undefined;
          lastSent = at;
          return;
        } catch { retryMotionAt = at + 2000; }
      } else if (fenceAt !== undefined && !fenceReady) {
        const remaining = fenceAt + motionFenceTimeout - at;
        if (remaining > 0) return later(remaining);
        retryMotionAt = at + 2000;
      }
    }
    clearFence();
    if (!send({ type: 'move', x, y }, false)) return later(pointerInterval);
    pending = undefined;
    lastSent = at;
    // Send the initial point on the ordered channel before establishing a new hover epoch.
    if (channel?.readyState === 'open' && retryMotionAt === undefined &&
        send({ type: 'motion-fence', epoch: epoch + 1 }, false)) {
      epoch++;
      sequence = 0;
      fenceAt = at;
    }
  }

  return {
    move({ x, y }, hover) {
      const leavingHover = pending?.hover && !hover;
      if (!hover) clearFence();
      pending = { type: 'move', x, y, hover };
      if (timer === undefined || leavingHover) drain();
    },
    relative(dx, dy) {
      if (!dx && !dy) return;
      clearFence();
      if (pending?.type !== 'relmove') pending = { type: 'relmove', dx: 0, dy: 0 };
      pending.dx += dx;
      pending.dy += dy;
      if (Math.abs(pending.dx) > 32_000 || Math.abs(pending.dy) > 32_000) {
        // Release the remote buttons instead of replaying a drag after prolonged congestion.
        clear();
        release();
        return;
      }
      if (timer === undefined) drain();
    },
    acknowledge(value) {
      if (fenceAt === undefined || value !== epoch || fenceReady) return;
      fenceReady = true;
      drain();
    },
    flushRelative() {
      while (pending?.type === 'relmove') {
        if (!canSend() || !sendRelative(true)) return false;
      }
      return true;
    },
    channelClosed: drain,
    clear,
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { createMotionInput, createPointerMotion, isMotionChannel, isMotionControl, isMotionBarrier,
    isTrackpadDelta, TRACKPAD_HISTORY_MAX };
}
