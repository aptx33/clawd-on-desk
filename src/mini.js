// src/mini.js — Mini mode (edge snap, crabwalk, peek, window animations)
// Extracted from main.js L315-331, L2700-2911

const { screen } = require("electron");

module.exports = function initMini(ctx) {

const PEEK_OFFSET = 25;
const SNAP_TOLERANCE = 30;
const JUMP_PEAK_HEIGHT = 40;
const JUMP_DURATION = 350;
const CRABWALK_SPEED = 0.12;  // px/ms
let MINI_OFFSET_RATIO = ctx.theme.miniMode.offsetRatio;

let miniMode = false;
let miniEdge = "right";  // "left" | "right"
let miniTransitioning = false;
let miniSleepPeeked = false;
let miniPeeked = false;
let preMiniX = 0, preMiniY = 0;
let currentMiniX = 0;
let miniSnap = null;  // { y, width, height } — canonical rect to prevent DPI drift
let miniTransitionTimer = null;
let peekAnimTimer = null;
let isAnimating = false;

function refreshTheme() {
  MINI_OFFSET_RATIO = ctx.theme.miniMode.offsetRatio;
}

// ── Window animation ──
function animateWindowX(targetX, durationMs) {
  if (peekAnimTimer) { clearTimeout(peekAnimTimer); peekAnimTimer = null; }
  const bounds = ctx.win.getBounds();
  const startX = bounds.x;
  if (startX === targetX) { isAnimating = false; return; }
  isAnimating = true;
  const startTime = Date.now();
  const snapY = miniSnap ? miniSnap.y : bounds.y;
  const snapW = miniSnap ? miniSnap.width : bounds.width;
  const snapH = miniSnap ? miniSnap.height : bounds.height;
  let frameCount = 0;
  const step = () => {
    if (!ctx.win || ctx.win.isDestroyed()) { peekAnimTimer = null; isAnimating = false; return; }
    const t = Math.min(1, (Date.now() - startTime) / durationMs);
    const eased = t * (2 - t);
    const x = Math.round(startX + (targetX - startX) * eased);
    if (!Number.isFinite(x) || !Number.isFinite(snapY)) { peekAnimTimer = null; isAnimating = false; return; }
    try {
      ctx.win.setBounds({ x, y: snapY, width: snapW, height: snapH });
    } catch { peekAnimTimer = null; isAnimating = false; return; }
    ctx.syncHitWin();
    syncContainedClip();
    // Throttle bubble reposition to every 3rd frame (~20fps) — visually identical, less overhead
    if (ctx.bubbleFollowPet && ctx.pendingPermissions.length && (++frameCount % 3 === 0 || t >= 1)) ctx.repositionBubbles();
    if (t < 1) {
      peekAnimTimer = setTimeout(step, 16);
    } else {
      peekAnimTimer = null;
      isAnimating = false;
    }
  };
  step();
}

function animateWindowParabola(targetX, targetY, durationMs, onDone) {
  if (peekAnimTimer) { clearTimeout(peekAnimTimer); peekAnimTimer = null; }
  const bounds = ctx.win.getBounds();
  const startX = bounds.x, startY = bounds.y;
  if (startX === targetX && startY === targetY) {
    isAnimating = false;
    if (onDone) onDone();
    return;
  }
  isAnimating = true;
  const startTime = Date.now();
  let frameCount = 0;
  const step = () => {
    if (!ctx.win || ctx.win.isDestroyed()) { peekAnimTimer = null; isAnimating = false; return; }
    const t = Math.min(1, (Date.now() - startTime) / durationMs);
    const eased = t * (2 - t);
    const x = Math.round(startX + (targetX - startX) * eased);
    const arc = -4 * JUMP_PEAK_HEIGHT * t * (t - 1);
    const y = Math.round(startY + (targetY - startY) * eased - arc);
    if (!Number.isFinite(x) || !Number.isFinite(y)) { peekAnimTimer = null; isAnimating = false; if (onDone) onDone(); return; }
    try {
      ctx.win.setPosition(x, y);
    } catch { peekAnimTimer = null; isAnimating = false; if (onDone) onDone(); return; }
    ctx.syncHitWin();
    syncContainedClip();
    // Throttle bubble reposition to every 3rd frame (~20fps) — visually identical, less overhead
    if (ctx.bubbleFollowPet && ctx.pendingPermissions.length && (++frameCount % 3 === 0 || t >= 1)) ctx.repositionBubbles();
    if (t < 1) {
      peekAnimTimer = setTimeout(step, 16);
    } else {
      peekAnimTimer = null;
      isAnimating = false;
      if (onDone) onDone();
    }
  };
  step();
}

function seamBoundary(wa, yMid, edge) {
  const displays = screen.getAllDisplays();
  const cx = wa.x + wa.width / 2;
  const cy = wa.y + wa.height / 2;
  const local = displays.find((d) => {
    const area = ctx.getDisplayPetArea ? ctx.getDisplayPetArea(d) : d.workArea;
    return area &&
      cx >= area.x && cx <= area.x + area.width &&
      cy >= area.y && cy <= area.y + area.height;
  });
  const lb = local ? local.bounds : wa;
  const seam = edge === "right" ? lb.x + lb.width : lb.x;
  const overlapsY = (d) => Number.isFinite(yMid) && yMid >= d.bounds.y && yMid <= d.bounds.y + d.bounds.height;
  const hasNeighbour = displays.some((d) => {
    if (d === local || !overlapsY(d)) return false;
    const dEdge = edge === "right" ? d.bounds.x : d.bounds.x + d.bounds.width;
    return Math.abs(dEdge - seam) <= 4;
  });
  return hasNeighbour ? seam : null;
}

let containedBoundary = null;

function syncContainedClip() {
  if (!ctx.win || ctx.win.isDestroyed()) return;
  if (!miniMode || containedBoundary == null) {
    ctx.sendToRenderer("mini-clip", null);
    return;
  }
  const bounds = ctx.win.getBounds();
  if (!bounds.width) return;
  const fraction = (containedBoundary - bounds.x) / bounds.width;
  ctx.sendToRenderer("mini-clip", {
    fraction: Math.max(0, Math.min(1, fraction)),
    edge: miniEdge,
  });
}

// Shared X-position formula for mini mode (eliminates duplication across 4+ call sites)
function calcMiniX(wa, size) {
  if (miniEdge === "left") return wa.x - Math.round(size.width * MINI_OFFSET_RATIO);
  return wa.x + wa.width - Math.round(size.width * (1 - MINI_OFFSET_RATIO));
}

function miniPeekIn() {
  const offset = miniEdge === "left" ? PEEK_OFFSET : -PEEK_OFFSET;
  animateWindowX(currentMiniX + offset, 200);
}

function miniPeekOut() {
  animateWindowX(currentMiniX, 200);
}

function cancelMiniTransition() {
  miniTransitioning = false;
  if (miniTransitionTimer) { clearTimeout(miniTransitionTimer); miniTransitionTimer = null; }
  if (peekAnimTimer) { clearTimeout(peekAnimTimer); peekAnimTimer = null; }
  isAnimating = false;
}

function _getSize() {
  return ctx.getCurrentPixelSize ? ctx.getCurrentPixelSize() : ctx.SIZES[ctx.currentSize];
}

function checkMiniModeSnap() {
  if (miniMode) return;
  const bounds = ctx.win.getBounds();
  const size = _getSize();
  const mEdge = Math.round(size.width * 0.25);
  const centerX = bounds.x + size.width / 2;
  const displays = screen.getAllDisplays();
  for (const d of displays) {
    const wa = ctx.getDisplayPetArea ? ctx.getDisplayPetArea(d) : d.workArea;
    if (!wa) continue;
    const centerY = bounds.y + size.height / 2;
    if (centerX < wa.x || centerX > wa.x + wa.width) continue;
    if (centerY < wa.y || centerY > wa.y + wa.height) continue;
    // Right edge snap
    const rightLimit = wa.x + wa.width - size.width + mEdge;
    if (bounds.x >= rightLimit - SNAP_TOLERANCE) {
      enterMiniMode(wa, false, "right");
      return;
    }
    // Left edge snap
    const leftLimit = wa.x - mEdge;
    if (bounds.x <= leftLimit + SNAP_TOLERANCE) {
      enterMiniMode(wa, false, "left");
      return;
    }
  }
}

function enterMiniMode(wa, viaMenu, edge) {
  if (miniMode && !viaMenu) return;
  const bounds = ctx.win.getBounds();
  if (!viaMenu) {
    preMiniX = bounds.x;
    preMiniY = bounds.y;
  }
  miniMode = true;
  if (edge) miniEdge = edge;
  const size = _getSize();
  currentMiniX = calcMiniX(wa, size);
  miniSnap = { y: bounds.y, width: size.width, height: size.height };
  containedBoundary = seamBoundary(wa, bounds.y + size.height / 2, miniEdge);
  syncContainedClip();

  ctx.stopWakePoll();

  ctx.sendToRenderer("mini-mode-change", true, miniEdge);
  ctx.sendToHitWin("hit-state-sync", { miniMode: true });
  miniTransitioning = true;
  ctx.buildContextMenu();
  ctx.buildTrayMenu();

  const enterSvgState = ctx.doNotDisturb ? "mini-enter-sleep" : "mini-enter";

  if (viaMenu) {
    const adjacent = containedBoundary != null;
    let jumpTarget;
    if (adjacent) {
      jumpTarget = currentMiniX;
    } else {
      const displays = screen.getAllDisplays();
      if (miniEdge === "right") {
        let maxRight = 0;
        for (const d of displays) maxRight = Math.max(maxRight, d.bounds.x + d.bounds.width);
        jumpTarget = maxRight;
      } else {
        let minLeft = Infinity;
        for (const d of displays) minLeft = Math.min(minLeft, d.bounds.x);
        jumpTarget = minLeft - size.width;
      }
    }
    animateWindowParabola(jumpTarget, bounds.y, JUMP_DURATION, () => {
      ctx.applyState(enterSvgState);
      miniTransitionTimer = setTimeout(() => {
        miniSnap = { y: bounds.y, width: size.width, height: size.height };
        ctx.win.setBounds({ x: currentMiniX, y: miniSnap.y, width: miniSnap.width, height: miniSnap.height });
        ctx.syncHitWin();
        syncContainedClip();
        miniTransitionTimer = setTimeout(() => {
          miniTransitioning = false;
          ctx.applyState(ctx.doNotDisturb ? "mini-sleep" : "mini-idle");
        }, 3200);
      }, 300);
    });
  } else {
    animateWindowX(currentMiniX, 100);
    ctx.applyState(enterSvgState);
    miniTransitionTimer = setTimeout(() => {
      miniTransitioning = false;
      ctx.applyState(ctx.doNotDisturb ? "mini-sleep" : "mini-idle");
    }, 3200);
  }
}

function exitMiniMode() {
  if (!miniMode) return;
  cancelMiniTransition();
  // Keep miniMode = true and miniTransitioning = true during exit parabola.
  // This blocks ALL paths that check miniMode (always-on-top-changed,
  // display-metrics-changed, move-window-by, checkMiniModeSnap, etc.)
  // from interfering with the animation. Both flags clear in onDone.
  miniTransitioning = true;
  miniSnap = null;
  miniSleepPeeked = false;
  miniPeeked = false;

  const size = _getSize();
  const clamped = ctx.clampToScreen(preMiniX, preMiniY, size.width, size.height);
  const wa = ctx.getNearestPetArea(clamped.x + size.width / 2, clamped.y + size.height / 2);
  const mEdge = Math.round(size.width * 0.25);
  // Prevent right-edge re-snap
  if (clamped.x >= wa.x + wa.width - size.width + mEdge - SNAP_TOLERANCE) {
    clamped.x = wa.x + wa.width - size.width + mEdge - 100;
  }
  // Prevent left-edge re-snap
  if (clamped.x <= wa.x - mEdge + SNAP_TOLERANCE) {
    clamped.x = wa.x - mEdge + SNAP_TOLERANCE + 100;
  }

  animateWindowParabola(clamped.x, clamped.y, JUMP_DURATION, () => {
    miniMode = false;
    miniTransitioning = false;
    containedBoundary = null;
    ctx.sendToRenderer("mini-clip", null);
    ctx.sendToRenderer("mini-mode-change", false);
    ctx.sendToHitWin("hit-state-sync", { miniMode: false });
    ctx.buildContextMenu();
    ctx.buildTrayMenu();
    if (ctx.doNotDisturb) {
      ctx.doNotDisturb = false;
      ctx.sendToRenderer("dnd-change", false);
      ctx.sendToHitWin("hit-state-sync", { dndEnabled: false });
      ctx.buildContextMenu();
      ctx.buildTrayMenu();
      ctx.applyState("waking");
    } else {
      const resolved = ctx.resolveDisplayState();
      ctx.applyState(resolved, ctx.getSvgOverride(resolved));
    }
  });
}

function enterMiniViaMenu() {
  const bounds = ctx.win.getBounds();
  const size = _getSize();
  const wa = ctx.getNearestPetArea(bounds.x + size.width / 2, bounds.y + size.height / 2);

  // Auto-detect nearest edge
  const centerX = bounds.x + size.width / 2;
  const waMid = wa.x + wa.width / 2;
  const edge = centerX <= waMid ? "left" : "right";
  miniEdge = edge;

  preMiniX = bounds.x;
  preMiniY = bounds.y;
  miniTransitioning = true;

  // Send edge before crabwalk so CSS flip applies before animation starts
  ctx.sendToRenderer("mini-mode-change", true, edge);
  ctx.sendToHitWin("hit-state-sync", { miniMode: true });

  ctx.applyState("mini-crabwalk");

  const adjacent = seamBoundary(wa, bounds.y + size.height / 2, edge) != null;
  let edgeX;
  if (edge === "right") {
    edgeX = adjacent
      ? wa.x + wa.width - size.width
      : wa.x + wa.width - size.width + Math.round(size.width * 0.25);
  } else {
    edgeX = adjacent ? wa.x : wa.x - Math.round(size.width * 0.25);
  }
  const walkDist = Math.abs(bounds.x - edgeX);
  const walkDuration = walkDist / CRABWALK_SPEED;
  animateWindowX(edgeX, walkDuration);

  miniTransitionTimer = setTimeout(() => {
    enterMiniMode(wa, true, edge);
  }, walkDuration + 50);
}

function refreshContainedBoundary(wa, yMid) {
  containedBoundary = seamBoundary(wa, yMid, miniEdge);
}

function getContainedSeam() {
  if (containedBoundary == null) return null;
  return { boundary: containedBoundary, edge: miniEdge };
}

function handleDisplayChange() {
  if (!ctx.win || ctx.win.isDestroyed()) return;
  if (!miniMode) return;
  const size = _getSize();
  const snapY = miniSnap ? miniSnap.y : ctx.win.getBounds().y;
  const wa = ctx.getNearestPetArea(currentMiniX + size.width / 2, snapY + size.height / 2);
  currentMiniX = calcMiniX(wa, size);
  const clampedY = Math.max(wa.y, Math.min(snapY, wa.y + wa.height - size.height));
  miniSnap = { y: clampedY, width: size.width, height: size.height };
  ctx.win.setBounds({ x: currentMiniX, y: clampedY, width: size.width, height: size.height });
  ctx.syncHitWin();
  refreshContainedBoundary(wa, clampedY + size.height / 2);
  syncContainedClip();
}

function handleResize(sizeKey) {
  const size = ctx.SIZES[sizeKey] || _getSize();
  if (!miniMode) return false;
  const { y } = ctx.win.getBounds();
  const wa = ctx.getNearestPetArea(currentMiniX + size.width / 2, y + size.height / 2);
  currentMiniX = calcMiniX(wa, size);
  const clampedY = Math.max(wa.y, Math.min(y, wa.y + wa.height - size.height));
  miniSnap = { y: clampedY, width: size.width, height: size.height };
  ctx.win.setBounds({ x: currentMiniX, y: clampedY, width: size.width, height: size.height });
  ctx.syncHitWin();
  refreshContainedBoundary(wa, clampedY + size.height / 2);
  syncContainedClip();
  return true;
}

function restoreFromPrefs(prefs, size) {
  preMiniX = prefs.preMiniX || 0;
  preMiniY = prefs.preMiniY || 0;
  miniEdge = prefs.miniEdge || "right";
  const wa = ctx.getNearestPetArea(prefs.x + size.width / 2, prefs.y + size.height / 2);
  currentMiniX = calcMiniX(wa, size);
  const startY = Math.max(wa.y, Math.min(prefs.y, wa.y + wa.height - size.height));
  miniSnap = { y: startY, width: size.width, height: size.height };
  miniMode = true;
  miniTransitioning = false;
  miniSleepPeeked = false;
  miniPeeked = false;
  refreshContainedBoundary(wa, startY + size.height / 2);
  return { x: currentMiniX, y: startY };
}

function getMiniMode() { return miniMode; }
function getMiniEdge() { return miniEdge; }
function getMiniTransitioning() { return miniTransitioning; }
function getMiniSleepPeeked() { return miniSleepPeeked; }
function setMiniSleepPeeked(v) { miniSleepPeeked = v; }
function getMiniPeeked() { return miniPeeked; }
function setMiniPeeked(v) { miniPeeked = v; }
function getIsAnimating() { return isAnimating; }
function getPreMiniX() { return preMiniX; }
function getPreMiniY() { return preMiniY; }
function getCurrentMiniX() { return currentMiniX; }
function getMiniSnap() { return miniSnap; }

function cleanup() {
  if (miniTransitionTimer) { clearTimeout(miniTransitionTimer); miniTransitionTimer = null; }
  if (peekAnimTimer) { clearTimeout(peekAnimTimer); peekAnimTimer = null; }
}

return {
  enterMiniMode, exitMiniMode, enterMiniViaMenu,
  miniPeekIn, miniPeekOut, checkMiniModeSnap, cancelMiniTransition,
  animateWindowX, animateWindowParabola,
  refreshTheme, syncContainedClip, getContainedSeam,
  handleDisplayChange, handleResize, restoreFromPrefs,
  getMiniMode, getMiniEdge, getMiniTransitioning, getMiniSleepPeeked, setMiniSleepPeeked, getMiniPeeked, setMiniPeeked,
  getIsAnimating, getPreMiniX, getPreMiniY, getCurrentMiniX, getMiniSnap,
  get MINI_OFFSET_RATIO() { return MINI_OFFSET_RATIO; },
  PEEK_OFFSET,
  cleanup,
};

};
