"use strict";

// src/quota-panel.js — Quota panel window management
// [quota] Independent module — manages BrowserWindow for hover card & tray panel.

const { BrowserWindow, ipcMain, screen } = require("electron");
const path = require("path");

const isMac = process.platform === "darwin";
const PANEL_WIDTH = 340;
const HOVER_SHOW_DELAY = 2000;
const HOVER_HIDE_DELAY = 500;
const HOVER_PANEL_GAP = 6;
const TRAY_REOPEN_GUARD_MS = 300;
const MAC_TOPMOST_LEVEL = "pop-up-menu";
const COMPACT_MAX_HEIGHT = 65;
const COMPACT_MAX_WIDTH = 45;
const COMPACT_MIN_WIDTH = 45;
const COMPACT_GAP = 3;

function canShowHover(ctx) {
  if (ctx.miniMode) return false;
  if (ctx.isPetVisible && !ctx.isPetVisible()) return false;
  return true;
}

function canShowCompact(ctx, panelMode = null) {
  return panelMode !== "tray" && canShowHover(ctx);
}

function getCompactQuotaSummary(data) {
  let cursorRemaining = "--";
  if (data?.cursor?.mode === "usage") {
    // 按用量计费时气泡只放 API 池，Auto 池在悬停面板查看
    const pct = Number.isFinite(data.cursor.apiRemainingPercent)
      ? data.cursor.apiRemainingPercent
      : data.cursor.remainingPercent;
    if (Number.isFinite(pct)) cursorRemaining = `${pct}%`;
  } else if (Number.isFinite(data?.cursor?.remaining)) {
    cursorRemaining = String(Math.max(0, Math.round(data.cursor.remaining)));
  }
  let codexRemaining = "--";

  for (const credential of data?.codex || []) {
    const weeklyLimit = (credential?.limits || []).find((limit) =>
      !limit.limitName
      && Number.isFinite(limit.windowDurationMins)
      && Math.round(limit.windowDurationMins) === 10080
      && Number.isFinite(limit.usedPercent)
    );
    if (!weeklyLimit) continue;
    codexRemaining = `${Math.max(0, Math.min(100, Math.round(100 - weeklyLimit.usedPercent)))}%`;
    break;
  }

  return { cursorRemaining, codexRemaining };
}

function getCompactBubbleSize(petVisibleHeight) {
  const safeHeight = Number.isFinite(petVisibleHeight)
    ? Math.max(1, Math.round(petVisibleHeight))
    : COMPACT_MAX_HEIGHT;
  const height = Math.min(COMPACT_MAX_HEIGHT, safeHeight);
  const width = Math.max(COMPACT_MIN_WIDTH, Math.min(COMPACT_MAX_WIDTH, Math.round(height * 0.82)));
  return { width, height };
}

function getCompactBubbleBounds(hitRect, petArea, size) {
  const x = Math.round(hitRect.right + COMPACT_GAP);
  let y = Math.round(hitRect.bottom - size.height);

  y = Math.max(petArea.y, Math.min(y, petArea.y + petArea.height - size.height));
  return { x, y, width: size.width, height: size.height };
}

// 悬停面板不与桌宠及右侧紧凑气泡重叠：优先放在气泡右侧，放不下再翻到桌宠左侧
function getHoverPanelX(hitRect, compactWidth, workArea) {
  const rightX = Math.round(hitRect.right + COMPACT_GAP + compactWidth + HOVER_PANEL_GAP);
  if (rightX + PANEL_WIDTH <= workArea.x + workArea.width) return rightX;
  const leftX = Math.round(hitRect.left - PANEL_WIDTH - HOVER_PANEL_GAP);
  if (leftX >= workArea.x) return leftX;
  return Math.max(workArea.x, workArea.x + workArea.width - PANEL_WIDTH);
}

module.exports = function initQuotaPanel(ctx) {
  let _panelWin = null;
  let _compactWin = null;
  let _compactReady = false;
  let _panelHeight = 400;
  let _hoverShowTimer = null;
  let _hoverHideTimer = null;
  let _mouseInPanel = false;
  let _mode = null; // "hover" | "tray"
  let _lastTrayHideTime = 0;
  const petWin = ctx.win;

  function _createCompactWindow() {
    if (_compactWin && !_compactWin.isDestroyed()) return _compactWin;

    _compactWin = new BrowserWindow({
      width: COMPACT_MAX_WIDTH,
      height: COMPACT_MAX_HEIGHT,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      focusable: false,
      hasShadow: false,
      fullscreenable: false,
      enableLargerThanScreen: true,
      webPreferences: {
        preload: path.join(__dirname, "preload-quota-compact.js"),
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    _compactWin.setIgnoreMouseEvents(true);

    if (isMac) {
      _compactWin.setAlwaysOnTop(true, MAC_TOPMOST_LEVEL);
      try {
        _compactWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      } catch {}
    }

    _compactWin.loadFile(path.join(__dirname, "quota-compact.html"));
    _compactWin.webContents.on("did-finish-load", () => {
      _compactReady = true;
      _sendCompactData();
      syncCompactVisibility();
    });
    _compactWin.on("closed", () => {
      _compactWin = null;
      _compactReady = false;
    });
    return _compactWin;
  }

  function _createWindow() {
    if (_panelWin && !_panelWin.isDestroyed()) return _panelWin;

    _panelWin = new BrowserWindow({
      width: PANEL_WIDTH,
      height: _panelHeight,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      focusable: _mode === "tray",
      hasShadow: false,
      webPreferences: {
        preload: path.join(__dirname, "preload-quota.js"),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });

    if (isMac) {
      _panelWin.setAlwaysOnTop(true, MAC_TOPMOST_LEVEL);
      try {
        _panelWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      } catch {}
    }

    _panelWin.loadFile(path.join(__dirname, "quota-panel.html"));

    // [调试] 打开 DevTools 微调样式，调试完删除下面两行
    // _panelWin.webContents.openDevTools({ mode: "detach" });
    // [调试] 面板加载完后自动以 tray 模式常驻显示，调试完删除
    // _panelWin.webContents.once("did-finish-load", () => { showTray(); });

    _panelWin.webContents.on("did-finish-load", () => {
      _sendData();
      _sendConfig();
    });

    _panelWin.on("blur", () => {
      if (_mode === "tray") {
        hidePanel();
      }
    });

    _panelWin.on("closed", () => { _panelWin = null; });

    return _panelWin;
  }

  function _sendData() {
    if (!_panelWin || _panelWin.isDestroyed()) return;
    const data = ctx.getQuotaData();
    _panelWin.webContents.send("quota-data", data);
  }

  function _sendCompactData() {
    if (!_compactReady || !_compactWin || _compactWin.isDestroyed()) return;
    _compactWin.webContents.send("quota-compact-data", getCompactQuotaSummary(ctx.getQuotaData()));
  }

  function _sendConfig() {
    if (!_panelWin || _panelWin.isDestroyed()) return;
    _panelWin.webContents.send("quota-config", {
      quotaShowCursor: ctx.getQuotaPref("quotaShowCursor"),
      quotaShowCodex: ctx.getQuotaPref("quotaShowCodex"),
      quotaShowAntigravity: ctx.getQuotaPref("quotaShowAntigravity"),
      quotaShowGemini: ctx.getQuotaPref("quotaShowGemini"),
    });
  }

  // ── Positioning ──

  function repositionCompact() {
    if (!_compactWin || _compactWin.isDestroyed()) return;
    const currentPetWin = ctx.win;
    if (!currentPetWin || currentPetWin.isDestroyed()) return;

    const bounds = currentPetWin.getBounds();
    const hitRect = ctx.getHitRectScreen(bounds);
    const visibleHeight = ctx.getPetVisibleHeight
      ? ctx.getPetVisibleHeight(bounds)
      : hitRect.bottom - hitRect.top;
    const size = getCompactBubbleSize(visibleHeight);
    const petArea = ctx.getNearestPetArea(
      Math.round((hitRect.left + hitRect.right) / 2),
      Math.round((hitRect.top + hitRect.bottom) / 2)
    );
    _compactWin.setBounds(getCompactBubbleBounds(hitRect, petArea, size));
  }

  function syncCompactVisibility() {
    if (!_compactReady || !_compactWin || _compactWin.isDestroyed()) return;
    if (!canShowCompact(ctx, _mode)) {
      _compactWin.hide();
      return;
    }
    repositionCompact();
    if (!_compactWin.isVisible()) {
      _compactWin.showInactive();
      // macOS 的 showInactive() 会重置 NSWindowCollectionBehavior，
      // 显示后重新应用桌宠同款跨 Space 常驻属性。
      if (typeof ctx.reapplyMacVisibility === "function") ctx.reapplyMacVisibility();
    }
  }

  function _positionForHover() {
    if (!_panelWin || _panelWin.isDestroyed()) return;
    const petWin = ctx.win;
    if (!petWin || petWin.isDestroyed()) return;

    const bounds = petWin.getBounds();
    const hitRect = ctx.getHitRectScreen(bounds);

    const visibleHeight = ctx.getPetVisibleHeight
      ? ctx.getPetVisibleHeight(bounds)
      : hitRect.bottom - hitRect.top;
    const compactWidth = getCompactBubbleSize(visibleHeight).width;
    let y = Math.round((hitRect.top + hitRect.bottom) / 2 - _panelHeight / 2);
    const wa = ctx.getNearestWorkArea(Math.round(hitRect.right), y);
    const x = getHoverPanelX(hitRect, compactWidth, wa);
    // Y 边界钳制（底部留 20px 间距）
    const BOTTOM_MARGIN = 20;
    y = Math.max(wa.y, Math.min(y, wa.y + wa.height - _panelHeight - BOTTOM_MARGIN));

    _panelWin.setBounds({ x, y, width: PANEL_WIDTH, height: _panelHeight });
  }

  function _positionForTray() {
    if (!_panelWin || _panelWin.isDestroyed()) return;
    const tray = ctx.tray;
    if (!tray) return;

    const trayBounds = tray.getBounds();
    let x = Math.round(trayBounds.x + trayBounds.width / 2 - PANEL_WIDTH / 2);
    let y = Math.round(trayBounds.y + trayBounds.height + 4);

    // 边界钳制
    try {
      const display = screen.getDisplayNearestPoint({ x, y });
      const wa = display.workArea;
      x = Math.max(wa.x, Math.min(x, wa.x + wa.width - PANEL_WIDTH));
      y = Math.max(wa.y, Math.min(y, wa.y + wa.height - _panelHeight));
    } catch {}

    _panelWin.setBounds({ x, y, width: PANEL_WIDTH, height: _panelHeight });
  }

  // ── Show / Hide ──

  function showHover() {
    if (!canShowHover(ctx)) return;
    if (ctx.pendingPermissions && ctx.pendingPermissions.length > 0) return;
    if (isVisible() && _mode === "hover") return;

    _mode = "hover";
    _createWindow();
    if (_panelWin.isDestroyed()) return;
    _panelWin.setFocusable(false);
    _positionForHover();
    _panelWin.showInactive();
    syncCompactVisibility();
    _sendData();
    ctx.refreshQuotaIfStale(600000);
  }

  function showTray() {
    _mode = "tray";
    _createWindow();
    if (_panelWin.isDestroyed()) return;
    _panelWin.setFocusable(true);
    _positionForTray();
    _panelWin.show();
    _panelWin.focus();
    syncCompactVisibility();
    _sendData();
    ctx.refreshQuotaIfStale(600000);
  }

  function hidePanel() {
    // [调试] 禁用隐藏，让面板常驻桌面方便 DevTools 微调，调试完删除下面的 return
    // return;
    _clearTimers();
    _mouseInPanel = false;
    if (_mode === "tray") _lastTrayHideTime = Date.now();
    if (_panelWin && !_panelWin.isDestroyed()) {
      _panelWin.hide();
    }
    _mode = null;
    syncCompactVisibility();
  }

  function isVisible() {
    return _panelWin && !_panelWin.isDestroyed() && _panelWin.isVisible();
  }

  function toggleTray() {
    if (isVisible() && _mode === "tray") {
      hidePanel();
    } else {
      // blur 事件导致面板刚关闭时，忽略本次 click 避免立即重新打开
      if (Date.now() - _lastTrayHideTime < TRAY_REOPEN_GUARD_MS) return;
      showTray();
    }
  }

  // ── Hover timers ──

  function _clearTimers() {
    if (_hoverShowTimer) { clearTimeout(_hoverShowTimer); _hoverShowTimer = null; }
    if (_hoverHideTimer) { clearTimeout(_hoverHideTimer); _hoverHideTimer = null; }
  }

  function scheduleHoverShow() {
    if (!canShowHover(ctx)) return;
    if (isVisible()) return;
    _clearTimers();
    _hoverShowTimer = setTimeout(() => {
      _hoverShowTimer = null;
      if (!ctx.mouseOverPet) return;
      showHover();
    }, HOVER_SHOW_DELAY);
  }

  function scheduleHoverHide() {
    cancelHoverShow();
    if (_mode !== "hover") return;
    if (_hoverHideTimer) { clearTimeout(_hoverHideTimer); _hoverHideTimer = null; }
    _hoverHideTimer = setTimeout(() => {
      _hoverHideTimer = null;
      if (!_mouseInPanel) {
        hidePanel();
      }
    }, HOVER_HIDE_DELAY);
  }

  function cancelHoverShow() {
    if (_hoverShowTimer) { clearTimeout(_hoverShowTimer); _hoverShowTimer = null; }
  }

  // ── IPC handlers ──

  ipcMain.on("quota-panel-height", (_event, height) => {
    if (typeof height === "number" && height > 0) {
      _panelHeight = Math.min(height + 2, 520);
      if (_panelWin && !_panelWin.isDestroyed() && _panelWin.isVisible()) {
        if (_mode === "hover") _positionForHover();
        else if (_mode === "tray") _positionForTray();
      }
    }
  });

  ipcMain.on("quota-refresh", () => {
    ctx.refreshQuota();
  });

  ipcMain.on("quota-save-config", (_event, key, value) => {
    ctx.setQuotaPref(key, value);
  });

  ipcMain.on("quota-panel-mouse-enter", () => {
    _mouseInPanel = true;
    _clearTimers();
  });

  ipcMain.on("quota-panel-mouse-leave", () => {
    _mouseInPanel = false;
    if (_mode === "hover") {
      scheduleHoverHide();
    }
  });

  ipcMain.on("quota-open-settings", () => {
    hidePanel();
    if (ctx.popUpTrayMenu) ctx.popUpTrayMenu();
  });

  // ── Data update subscription ──
  const unsubscribeQuota = ctx.onQuotaUpdate(() => {
    _sendData();
    _sendCompactData();
  });

  const syncCompact = () => syncCompactVisibility();
  if (petWin && !petWin.isDestroyed()) {
    petWin.on("move", syncCompact);
    petWin.on("resize", syncCompact);
    petWin.on("show", syncCompact);
    petWin.on("hide", syncCompact);
  }
  screen.on("display-metrics-changed", syncCompact);
  screen.on("display-added", syncCompact);
  screen.on("display-removed", syncCompact);
  _createCompactWindow();

  function cleanup() {
    _clearTimers();
    unsubscribeQuota();
    if (petWin && !petWin.isDestroyed()) {
      petWin.removeListener("move", syncCompact);
      petWin.removeListener("resize", syncCompact);
      petWin.removeListener("show", syncCompact);
      petWin.removeListener("hide", syncCompact);
    }
    screen.removeListener("display-metrics-changed", syncCompact);
    screen.removeListener("display-added", syncCompact);
    screen.removeListener("display-removed", syncCompact);
    if (_compactWin && !_compactWin.isDestroyed()) _compactWin.destroy();
    if (_panelWin && !_panelWin.isDestroyed()) _panelWin.destroy();
  }

  return {
    showHover,
    showTray,
    hidePanel,
    toggleTray,
    isVisible,
    scheduleHoverShow,
    scheduleHoverHide,
    cancelHoverShow,
    sendData: _sendData,
    getCompactWindow: () => _compactWin,
    repositionCompact,
    syncCompactVisibility,
    cleanup,
  };
};

module.exports.__test = {
  canShowHover,
  canShowCompact,
  getCompactQuotaSummary,
  getCompactBubbleSize,
  getCompactBubbleBounds,
  getHoverPanelX,
};
